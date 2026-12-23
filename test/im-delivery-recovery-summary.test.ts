import { afterEach, describe, expect, it, vi } from 'vitest';
import { mkdtempSync, mkdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { generateDeliveryRecoverySummary, type ImDeliveryRecoveryInput } from '../src/services/im-delivery-recovery-summary.js';
import { proxyClients, proxyConfigSchema } from '../src/services/model-proxy/config.js';
import { startModelProxy } from '../src/services/model-proxy/server.js';
import type { InvocationRequest } from '../src/services/constrained-invocation/contract.js';

const actor = 'cli_fixture';
const alias = 'im-delivery-' + actor;
const token = 'synthetic-test-token-not-a-credential'.repeat(2);
const sample: ImDeliveryRecoveryInput = {
  sourceTurnId: 'om_source', userTask: '查明原因',
  approvedFacts: [
    { sourceTurnId: 'om_source', kind: 'public_progress', text: '已读取样例。' },
    { sourceTurnId: 'om_source', kind: 'verified_result',
      receipt: { scope: 'partial_result', finding: '回执版本为 v1，渲染器只接受 v2。', nextStep: '验证 v2。' } },
  ],
};
const closes: (() => Promise<void>)[] = [];
afterEach(async () => { await Promise.all(closes.splice(0).map(close => close())); });

async function fixture() {
  const dataDir = mkdtempSync(join(tmpdir(), 'botmux-recovery-summary-test-'));
  const profile = { sourceBotId: actor, model: 'native-model', dataDir };
  const dir = join(dataDir, 'im-delivery-model-proxy', actor);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const cfg = proxyConfigSchema.parse({
    host: '127.0.0.1', port: 0,
    models: { [alias]: { bot: 'dedicated', model: profile.model, deadlineMs: 5000 } },
    clients: [{ id: actor, models: [alias], tokenEnv: 'SYNTHETIC_PROXY_TOKEN' }],
  });
  const native = vi.fn(async (request: InvocationRequest) => ({
    requestId: request.requestId, configuredModel: request.model, actualModel: null, state: 'completed' as const,
    output: { content: JSON.stringify({ selected: [1] }), tool_calls: [] }, error: null,
    startedAt: new Date().toISOString(), durationMs: 5, startupMs: 1, reasoningEffort: null, usage: null, usageSource: null,
  }));
  const proxy = await startModelProxy({ config: cfg, clients: proxyClients(cfg, { SYNTHETIC_PROXY_TOKEN: token }),
    backend: () => ({ capabilities: async () => ({ supported: true }), start: native, get: vi.fn(), cancel: vi.fn() }) });
  closes.push(() => proxy.close());
  const config = { ...cfg, port: proxy.port };
  const save = (key: string, value: string) => writeFileSync(join(dir, key), value, { mode: 0o600 });
  save('config.json', JSON.stringify(config)); save('client-token', token);
  return { profile, config, save, native };
}

describe('original-topic delivery with a licensed loopback model-only proxy', () => {
  it('uses the authenticated proxy, with the configured native model and no tool definitions', async () => {
    const { profile, native } = await fixture();
    const r = await generateDeliveryRecoverySummary(sample, profile);
    expect(r).toMatchObject({ kind: 'partial', reason: 'insufficient_evidence' });
    const text = r.kind === 'partial' && r.text;
    expect(text).toContain('渲染器只接受 v2');
    expect(text).not.toContain('已读取样例');
    expect(native).toHaveBeenCalledTimes(1);
    const first = native.mock.calls[0][0];
    expect(first.model).toBe(profile.model);
    const input = JSON.parse(first.prompt.split('CHAT_REQUEST_JSON:\n')[1]);
    expect(input).toMatchObject({ model: alias, tool_choice: 'none', response_format: { type: 'json_schema' } });
    expect(input.tools).toBeUndefined();
    expect(input.messages[1].content).toContain(sample.userTask);
    expect(first.prompt).not.toContain(token);
    await generateDeliveryRecoverySummary(sample, profile);
    expect(native.mock.calls[1][0].requestId).toBe(first.requestId);
  });

  it('delivers an already-verified full result even without a model', async () => {
    const { profile, native } = await fixture();
    const accepted: ImDeliveryRecoveryInput = { ...sample, approvedFacts: [sample.approvedFacts[0],
      { sourceTurnId: 'om_source', kind: 'verified_result', receipt: { scope: 'requested_result', finding: '结果正文。' } }] };
    for (const p of [undefined, profile]) expect(await generateDeliveryRecoverySummary(accepted, p))
      .toEqual({ kind: 'recovered', text: '结果正文。' });
    expect(native).not.toHaveBeenCalled();
  });

  it('keeps partial facts if the authorized alias, source bot, model or client secret differs', async () => {
    const { profile, config, save, native } = await fixture();
    const result = (p = profile) => generateDeliveryRecoverySummary(sample, p);
    const partial = { kind: 'partial', reason: 'model_unavailable' };
    expect(await generateDeliveryRecoverySummary(sample)).toMatchObject(partial);
    expect(await result({ ...profile, sourceBotId: '../fixture' })).toMatchObject(partial);
    expect(await result({ ...profile, model: 'different' })).toMatchObject(partial);
    save('config.json', JSON.stringify({ ...config, clients: [{ ...config.clients[0], id: 'other' }] }));
    expect(await result()).toMatchObject(partial);
    save('config.json', JSON.stringify({ ...config, clients: [{ ...config.clients[0], models: [alias, 'other'] }] }));
    expect(await result()).toMatchObject(partial);
    save('config.json', JSON.stringify(config)); save('client-token', 'not-the-server-token'.repeat(3));
    expect(await result()).toMatchObject(partial);
    expect(native).not.toHaveBeenCalled();
  });

  it('refuses redirects without forwarding the credential or following the new URL', async () => {
    const { profile, config, save, native } = await fixture();
    const redirected = vi.fn((_req, res) => { res.writeHead(200); res.end(); });
    const next = createServer(redirected);
    await new Promise<void>(resolve => next.listen(0, '127.0.0.1', resolve));
    const targetPort = (next.address() as AddressInfo).port;
    const first = createServer((_req, res) => {
      res.writeHead(307, { Location: 'http://127.0.0.1:' + targetPort + '/redirect' }); res.end();
    });
    await new Promise<void>(resolve => first.listen(0, '127.0.0.1', resolve));
    try {
      save('config.json', JSON.stringify({ ...config, port: (first.address() as AddressInfo).port }));
      expect(await generateDeliveryRecoverySummary(sample, profile)).toMatchObject({ kind: 'partial', reason: 'model_unavailable' });
      expect(redirected).not.toHaveBeenCalled();
      expect(native).not.toHaveBeenCalled();
    } finally {
      await Promise.all([first, next].map(server => new Promise<void>(done => server.close(() => done()))));
    }
  });

  it('never reads unknown tool fields or credentials as receipts; blocks empty and cancelled turns', async () => {
    const { profile, native } = await fixture();
    for (const bad of [
      { ...sample, sourceTurnId: 'om_foreign' }, { ...sample, userTask: 'authorization: Bearer example-value' },
      { ...sample, approvedFacts: [{ ...sample.approvedFacts[0], stdout: 'private' }] },
      { ...sample, approvedFacts: [{ kind: 'reasoning', text: 'hidden', sourceTurnId: 'om_source' }] },
      { ...sample, approvedFacts: [{ kind: 'public_progress', text: 'auth_token=fixture', sourceTurnId: 'om_source' }] },
    ]) {
      expect(await generateDeliveryRecoverySummary(bad as ImDeliveryRecoveryInput, profile)).toEqual({ kind: 'blocked', reason: 'invalid_evidence' });
    }
    expect(await generateDeliveryRecoverySummary({ ...sample, approvedFacts: [] }, profile)).toEqual({ kind: 'blocked', reason: 'no_evidence' });
    expect(await generateDeliveryRecoverySummary(sample, profile, AbortSignal.abort())).toEqual({ kind: 'blocked', reason: 'aborted' });
    expect(native).not.toHaveBeenCalled();
  });

  it('preserves known progress when the caller’s model deadline expires', async () => {
    const { profile, native } = await fixture();
    const original = native.getMockImplementation()!;
    let release!: () => void;
    const held = new Promise<void>(resolve => { release = resolve; });
    native.mockImplementationOnce(async request => { await held; return original(request); });
    try {
      expect(await generateDeliveryRecoverySummary(sample, profile, AbortSignal.timeout(75)))
        .toMatchObject({ kind: 'partial', reason: 'model_unavailable', text: expect.stringContaining('已读取样例') });
    } finally { release(); }
  });

  it('drops invalid evidence selection or a model substitution and preserves the exact public facts', async () => {
    const { profile, native } = await fixture();
    const original = native.getMockImplementation()!;
    for (const selected of [[2], [0, 0], []]) {
      native.mockImplementationOnce(async req => ({ ...await original(req), output: { content: JSON.stringify({ selected }), tool_calls: [] } }));
      expect(await generateDeliveryRecoverySummary(sample, profile)).toMatchObject({ kind: 'partial', reason: 'model_unavailable' });
    }
    native.mockImplementationOnce(async req => ({ ...await original(req), configuredModel: 'other' }));
    expect(await generateDeliveryRecoverySummary(sample, profile)).toMatchObject({ kind: 'partial', reason: 'model_unavailable' });
  });
});
