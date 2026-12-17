import type { ChildProcess } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { normalizeInteractiveCardInput } from '../src/core/interactive-card-input.js';
import { SqliteCardActionProvenanceStore } from '../src/core/plugins/card-action-provenance.js';
import {
  buildPluginCardActionCapabilitiesSnapshot,
  parsePluginCardActionCapabilitiesSnapshot,
  pluginCardActionCapabilityRecords,
  serializePluginCardActionCapabilitiesSnapshot,
} from '../src/core/plugins/card-actions/capabilities.js';
import {
  createPluginCardActionGateway,
  createPluginCardCallbackPolicy,
} from '../src/core/plugins/card-actions/gateway.js';
import { derivePluginMicroFeedbackIdempotencyKey } from '../src/core/plugins/card-actions/protocol.js';
import type { InstalledPluginRecord, PluginRegistryFile } from '../src/core/plugins/types.js';
import { spawnTsScript } from './helpers/ts-runner.js';
import { readJsonLines } from './helpers/read-json-lines.js';

const fixturePath = resolve('test/fixtures/plugin-card-action-service.ts');
const children = new Set<ChildProcess>();
const tempRoots = new Set<string>();

const recordFor = (pluginId = 'example-actions'): InstalledPluginRecord => {
  const now = new Date(0).toISOString();
  return {
    id: pluginId,
    packageName: `@botmux-ai/plugin-${pluginId}`,
    version: '1.0.0',
    source: { type: 'local', spec: `/plugins/${pluginId}` },
    manifest: { schemaVersion: 1, id: pluginId, service: { mode: 'auto' } },
    contributions: {
      service: { entry: 'service/index.js', mode: 'auto' },
      cardActions: {
        schemaVersion: 1,
        actions: ['example.review.submit'],
        endpoint: '/botmux/card-actions/v1',
      },
    },
    installedAt: now,
    updatedAt: now,
  };
};

const registryFor = (record: InstalledPluginRecord): PluginRegistryFile => ({
  schemaVersion: 1,
  plugins: { [record.id]: record },
});

const waitForReady = (child: ChildProcess): Promise<number> => new Promise((resolveReady, reject) => {
  let stdout = '';
  let stderr = '';
  const timeout = setTimeout(() => reject(new Error(`fixture_ready_timeout:${stderr}`)), 10_000);
  child.stderr?.on('data', chunk => { stderr += String(chunk); });
  child.stdout?.on('data', chunk => {
    stdout += String(chunk);
    const newline = stdout.indexOf('\n');
    if (newline < 0) return;
    clearTimeout(timeout);
    try {
      const ready = JSON.parse(stdout.slice(0, newline));
      resolveReady(ready.port);
    } catch (error) {
      reject(error);
    }
  });
  child.once('error', error => {
    clearTimeout(timeout);
    reject(error);
  });
  child.once('exit', code => {
    if (code !== null && code !== 0) {
      clearTimeout(timeout);
      reject(new Error(`fixture_exited:${code}:${stderr}`));
    }
  });
});

const startFixture = async (
  mode: string,
  options: { port?: number; token?: string; delayMs?: number } = {},
): Promise<{ child: ChildProcess; port: number; token: string; logPath: string }> => {
  const root = mkdtempSync(join(tmpdir(), 'botmux-card-action-fixture-'));
  tempRoots.add(root);
  const logPath = join(root, 'requests.ndjson');
  const token = options.token ?? 'fixture-token';
  const child = spawnTsScript(fixturePath, [
    String(options.port ?? 0),
    '/botmux/card-actions/v1',
    token,
    mode,
    logPath,
    String(options.delayMs ?? 0),
  ], { stdio: ['ignore', 'pipe', 'pipe'] });
  children.add(child);
  const port = await waitForReady(child);
  return { child, port, token, logPath };
};

const stopFixture = async (child: ChildProcess): Promise<void> => {
  if (child.exitCode !== null || child.signalCode !== null) return;
  const exited = new Promise<void>(resolveExit => child.once('exit', () => resolveExit()));
  child.kill('SIGTERM');
  await Promise.race([exited, new Promise(resolveWait => setTimeout(resolveWait, 2_000))]);
  children.delete(child);
};

const requestsFrom = (logPath: string): Array<Record<string, any>> => readJsonLines(logPath);

/**
 * Wait until the fixture has logged `count` requests, then return them.
 *
 * The fixture appends its log line from `request.on('end')` — i.e. only after it
 * has read the whole request body. When the gateway aborts on a short
 * `timeoutMs`, the abort races that read: the request genuinely arrived and the
 * assertion below is about arrival, but on a loaded CI runner the log line has
 * not landed yet and `requestsFrom()` returns []. Polling for arrival keeps the
 * assertion (the request WAS delivered despite the client giving up) while
 * removing the dependency on which side of the race won.
 *
 * Throws on timeout so a genuinely undelivered request still fails the test
 * rather than silently asserting on a short array.
 */
const waitForRequests = async (
  logPath: string,
  count: number,
  timeoutMs = 5_000,
): Promise<Array<Record<string, any>>> => {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const requests = requestsFrom(logPath);
    if (requests.length >= count) return requests;
    if (Date.now() >= deadline) {
      throw new Error(`fixture logged ${requests.length} request(s), expected ${count} within ${timeoutMs}ms`);
    }
    await new Promise(resolveWait => setTimeout(resolveWait, 20));
  }
};

afterEach(async () => {
  await Promise.all([...children].map(stopFixture));
  for (const root of tempRoots) rmSync(root, { recursive: true, force: true });
  tempRoots.clear();
});

describe('plugin card action gateway loopback integration', () => {
  it('将已启用插件的卡片动作完整转发并返回同步 ACK', async () => {
    const fixture = await startFixture('success', { token: 'per-plugin-secret' });
    const record = recordFor();
    const gateway = createPluginCardActionGateway({
      resolvePluginIds: appId => appId === 'cli_current' ? [record.id] : [],
      readRegistry: () => registryFor(record),
      readServiceState: () => ({
        pluginId: record.id,
        updatedAt: new Date().toISOString(),
        status: 'online',
        port: fixture.port,
      }),
      readToken: () => fixture.token,
    });

    const ack = await gateway.dispatch({
      event_id: 'evt-123',
      operator: { open_id: 'ou_verified', union_id: 'on_verified' },
      context: { open_message_id: 'om-123' },
      action: {
        name: 'submit',
        value: { action: 'example.review.submit', record_id: 'rec-1' },
        option: 'approve',
        form_value: { choice: 'approve', note: 'looks good' },
      },
    }, 'cli_current');

    expect(ack).toEqual({ toast: { type: 'success', content: 'accepted' } });
    expect(requestsFrom(fixture.logPath)).toEqual([expect.objectContaining({
      method: 'POST',
      url: '/botmux/card-actions/v1',
      authorization: 'Bearer per-plugin-secret',
      contentType: 'application/json',
      body: {
        schemaVersion: 1,
        eventId: 'evt-123',
        larkAppId: 'cli_current',
        operator: { open_id: 'ou_verified', union_id: 'on_verified' },
        context: { open_message_id: 'om-123' },
        actionName: 'example.review.submit',
        action: {
          name: 'submit',
          value: { action: 'example.review.submit', record_id: 'rec-1' },
          option: 'approve',
          options: null,
          inputValue: null,
          formValue: { choice: 'approve', note: 'looks good' },
        },
      },
    })]);
  });

  it('隔离不可用服务和非法插件响应', async () => {
    for (const testCase of [
      { mode: 'non2xx', responseMaxBytes: 1024, timeoutMs: 500 },
      { mode: 'redirect', responseMaxBytes: 1024, timeoutMs: 500 },
      { mode: 'invalid-json', responseMaxBytes: 1024, timeoutMs: 500 },
      { mode: 'invalid-schema', responseMaxBytes: 1024, timeoutMs: 500 },
      { mode: 'oversized', responseMaxBytes: 256, timeoutMs: 500 },
      { mode: 'success', responseMaxBytes: 1024, timeoutMs: 25, delayMs: 200 },
    ]) {
      const fixture = await startFixture(testCase.mode, { delayMs: testCase.delayMs });
      const record = recordFor();
      const gateway = createPluginCardActionGateway({
        resolvePluginIds: () => [record.id],
        readRegistry: () => registryFor(record),
        readServiceState: () => ({ pluginId: record.id, updatedAt: '', status: 'online', port: fixture.port }),
        readToken: () => fixture.token,
        responseMaxBytes: testCase.responseMaxBytes,
        timeoutMs: testCase.timeoutMs,
      });

      await expect(gateway.dispatch({
        action: { value: { action: 'example.review.submit' } },
      }, 'cli_current')).resolves.toBeUndefined();
      expect(await waitForRequests(fixture.logPath, 1)).toHaveLength(1);
      await stopFixture(fixture.child);
    }
  });

  it('服务与长连接恢复后无需重新注册业务 Handler', async () => {
    const record = recordFor();
    let fixture = await startFixture('success', { token: 'stable-token' });
    let activePort = fixture.port;
    const gateway = createPluginCardActionGateway({
      resolvePluginIds: () => [record.id],
      readRegistry: () => registryFor(record),
      readServiceState: () => ({ pluginId: record.id, updatedAt: '', status: 'online', port: activePort }),
      readToken: () => 'stable-token',
    });
    const event = { event_id: 'evt-reconnect', action: { value: { action: 'example.review.submit' } } };

    await expect(gateway.dispatch(event, 'cli_current')).resolves.toMatchObject({ toast: { type: 'success' } });
    expect(requestsFrom(fixture.logPath)).toHaveLength(1);
    await stopFixture(fixture.child);

    fixture = await startFixture('success', { token: 'stable-token' });
    activePort = fixture.port;
    await expect(gateway.dispatch({ ...event, event_id: 'evt-after-reconnect' }, 'cli_current'))
      .resolves.toMatchObject({ toast: { type: 'success' } });
    expect(requestsFrom(fixture.logPath)).toHaveLength(1);
  });

  it('端到端验证 microFeedback 发卡策略、SQLite provenance、回环投递与替换卡刷新', async () => {
    const fixture = await startFixture('micro-feedback-card', { token: 'mf-plugin-secret' });
    const nowIso = new Date(0).toISOString();
    const record: InstalledPluginRecord = {
      id: 'cognition-feedback',
      packageName: '@botmux-ai/plugin-cognition-feedback',
      version: '1.0.0',
      source: { type: 'local', spec: '/plugins/cognition-feedback' },
      manifest: { schemaVersion: 1, id: 'cognition-feedback', service: { mode: 'auto' } },
      contributions: {
        service: { entry: 'service/index.js', mode: 'auto' },
        cardActions: {
          schemaVersion: 1,
          microFeedback: true,
          endpoint: '/botmux/card-actions/v1',
        },
      },
      installedAt: nowIso,
      updatedAt: nowIso,
    };
    const registry = registryFor(record);

    // 1. Send-time CLI policy check via serialized capability snapshot
    const snapshot = parsePluginCardActionCapabilitiesSnapshot(
      serializePluginCardActionCapabilitiesSnapshot(
        buildPluginCardActionCapabilitiesSnapshot([record.id], registry),
      ),
    );
    expect(snapshot).toBeDefined();
    const sendPolicy = createPluginCardCallbackPolicy(
      pluginCardActionCapabilityRecords(snapshot!),
      record.id,
    );
    const correctionCard = {
      schema: '2.0',
      body: {
        elements: [
          {
            tag: 'form',
            name: 'mf_correction_form',
            elements: [
              { tag: 'input', name: 'correction_text', input_type: 'multiline_text' },
              {
                tag: 'button',
                name: 'submit_mf_correction',
                form_action_type: 'submit',
                behaviors: [
                  {
                    type: 'callback',
                    value: {
                      action: 'botmux.micro_feedback.corrected',
                      target_id: 'loop:2026/alpha-1',
                    },
                  },
                ],
              },
            ],
          },
        ],
      },
    };
    expect(normalizeInteractiveCardInput(JSON.stringify(correctionCard), { callbackPolicy: sendPolicy }).ok).toBe(true);
    const badActionCard = {
      schema: '2.0',
      body: {
        elements: [{
          tag: 'button',
          behaviors: [{ type: 'callback', value: { action: 'botmux.micro_feedback.evil', target_id: 'loop:1' } }],
        }],
      },
    };
    expect(normalizeInteractiveCardInput(JSON.stringify(badActionCard), { callbackPolicy: sendPolicy }).ok).toBe(false);

    // 2. Record card-sender provenance in real SQLite store (simulating `botmux send --plugin-card-action`)
    const dbRoot = mkdtempSync(join(tmpdir(), 'botmux-mf-provenance-'));
    tempRoots.add(dbRoot);
    const provenanceStore = SqliteCardActionProvenanceStore.open(join(dbRoot, 'provenance.sqlite'));
    try {
      provenanceStore.record({
        messageId: 'om_mf_card_1',
        larkAppId: 'cli_current',
        pluginId: record.id,
        source: 'cli-send',
        createdAt: Date.now() - 10_000,
      });
      const initialCreatedAt = provenanceStore.get('om_mf_card_1')!.createdAt;

      const gateway = createPluginCardActionGateway({
        resolvePluginIds: appId => appId === 'cli_current' ? [record.id] : [],
        readRegistry: () => registry,
        readServiceState: () => ({
          pluginId: record.id,
          updatedAt: new Date().toISOString(),
          status: 'online',
          port: fixture.port,
        }),
        readToken: () => fixture.token,
        readProvenance: messageId => provenanceStore.get(messageId),
        recordProvenance: input => provenanceStore.record(input),
      });

      const ack = await gateway.dispatch({
        event_id: 'evt-mf-1',
        operator: { open_id: 'ou_human_1', union_id: 'on_human_1' },
        context: { open_message_id: 'om_mf_card_1' },
        action: {
          name: 'submit_mf_correction',
          value: {
            action: 'botmux.micro_feedback.corrected',
            target_id: 'loop:2026/alpha-1',
          },
          form_value: {
            correction_text: '  Move deadline\x00\x1b to Friday\nnext week  ',
          },
        },
      }, 'cli_current');

      expect(ack).toMatchObject({
        toast: { type: 'success', content: 'feedback recorded' },
        card: { type: 'raw', data: { schema: '2.0' } },
      });

      const expectedKey = derivePluginMicroFeedbackIdempotencyKey({
        larkAppId: 'cli_current',
        openMessageId: 'om_mf_card_1',
        operatorId: 'open:ou_human_1',
        eventId: 'evt-mf-1',
      });
      expect(requestsFrom(fixture.logPath)).toEqual([expect.objectContaining({
        method: 'POST',
        url: '/botmux/card-actions/v1',
        authorization: 'Bearer mf-plugin-secret',
        contentType: 'application/json',
        body: expect.objectContaining({
          schemaVersion: 1,
          eventId: 'evt-mf-1',
          larkAppId: 'cli_current',
          operator: { open_id: 'ou_human_1', union_id: 'on_human_1' },
          context: { open_message_id: 'om_mf_card_1' },
          actionName: 'botmux.micro_feedback.corrected',
          microFeedback: {
            schemaVersion: 1,
            verdict: 'corrected',
            targetId: 'loop:2026/alpha-1',
            correctionText: 'Move deadline to Friday next week',
            idempotencyKey: expectedKey,
          },
        }),
      })]);

      // 3. Same-owner provenance refreshed after validated replacement card
      const refreshed = provenanceStore.get('om_mf_card_1');
      expect(refreshed).toMatchObject({
        messageId: 'om_mf_card_1',
        larkAppId: 'cli_current',
        pluginId: record.id,
        source: 'plugin-card-response',
      });
      expect(refreshed!.createdAt).toBeGreaterThanOrEqual(initialCreatedAt);
    } finally {
      provenanceStore.close();
    }
  });
});
