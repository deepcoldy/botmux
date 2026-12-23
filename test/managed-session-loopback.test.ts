import { afterEach, describe, expect, it } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { bytedcliLoopbackServices, managedSessionLoopbackServices } from '../src/core/bytedcli-protected-loopback.js';
import { startSessionProtectedHttpEgressHost, type ProtectedLoopbackService } from '../src/core/protected-http-egress-host.js';
import { startProtectedLocalServiceLoopbackBridge } from '../src/core/protected-http-egress-loopback.js';
import { normalizeProtectedHttpEgressPolicy, protectedHttpEgressPolicyDigest } from '../src/core/protected-http-egress.js';
import { loopbackFetchImpl } from '../src/core/loopback-fetch.js';
import { attestManagedOrigin, MANAGED_ORIGIN_ATTEST_ROUTE, MANAGED_ORIGIN_PROOF_DOMAIN, writeManagedOriginAttestationProof } from '../src/core/managed-origin-attestation.js';
import { SCHEDULE_DELEGATED_ADD_ROUTE, SCHEDULE_MANAGED_MUTATE_ROUTE } from '../src/core/dispatch-user-delegation.js';
import { loadWorkerFunction } from './helpers/worker-function-harness.js';
import { larkToolLoopbackService, usesLarkToolBinding } from '../src/core/lark-tool-binding.js';

describe('managed session commands through the protected loopback', () => {
  const cleanup: Array<() => Promise<void> | void> = [];
  afterEach(async () => { for (const close of cleanup.splice(0).reverse()) await close(); });
  async function fixture(forward: Parameters<typeof startSessionProtectedHttpEgressHost>[0]['forwardLoopbackService']) {
    const dataDir = mkdtempSync(join(tmpdir(), 'botmux-managed-loopback-'));
    cleanup.push(() => rmSync(dataDir, { recursive: true, force: true }));
    const policy = normalizeProtectedHttpEgressPolicy({ id: 'fixture.loopback.v1', targets: [{
      scheme: 'https', host: 'fixture.example.invalid', port: 443,
      denyRoutes: [{ methods: ['POST'], path: '/update' }],
    }] });
    const host = await startSessionProtectedHttpEgressHost({ sessionId: 'session-a', dataDir,
      policy, policyDigest: protectedHttpEgressPolicyDigest(policy), frozenAddresses: [['192.0.2.10']],
      loopbackServices: [...bytedcliLoopbackServices(17950), ...managedSessionLoopbackServices(17950)], forwardLoopbackService: forward });
    cleanup.push(() => host.close());
    const bridge = await startProtectedLocalServiceLoopbackBridge(host.loopbackServices.map(service => ({
      socketPath: host.socketPath, serviceId: service.id, listenPort: 0, method: service.method,
      path: service.path, forwardHeaders: service.forwardHeaders, attestProcessPeer: service.attestProcessPeer,
    })));
    cleanup.push(() => bridge.close());
    return { dataDir, port: Number(new URL(bridge.origin).port),
      post: (path: string, body: string, headers: Record<string, string> = {}) => loopbackFetchImpl(bridge.origin + path, {
        method: 'POST', headers: { 'content-type': 'application/json', ...headers }, body,
      }) };
  }
  it.each(['codex', 'claude'])('keeps managed scheduling available for %s with Lark CLI binding disabled', async cliId => {
    let registered: ProtectedLoopbackService[] = [];
    const scope = {
      refreshCliPluginGeneration() {}, readSessionMcpRuntimeManifest() { return null; },
      stopSessionMcpGatewayHost() {}, clearMcpGatewayLaunchRecord() {},
      config: { session: { dataDir: '/fixture/data' } }, process: { env: { BOTMUX_DAEMON_IPC_PORT: '17950' } },
      parseDaemonIpcPort: Number, usesLarkToolBinding, isWorkflowWorker() { return false; },
      larkToolLoopbackService, bytedcliLoopbackServices, managedSessionLoopbackServices,
      async startSessionProtectedHttpEgressHost(options: { loopbackServices: ProtectedLoopbackService[] }) {
        registered = options.loopbackServices; return {};
      }, sessionProtectedHttpEgressHost: null, log() {},
    };
    await loadWorkerFunction('prepareCliPluginGenerationAndGateway', scope)({
      sessionId: 'session-a', larkAppId: 'cli_app', chatId: 'oc_chat', cliId,
      backendType: 'pty', larkToolBinding: false,
      protectedHttpEgressPolicy: { pluginId: 'fixture', policy: {}, policyDigest: 'digest', frozenAddresses: [] },
    }, {});
    expect(registered.map(service => service.path)).toEqual(expect.arrayContaining([
      MANAGED_ORIGIN_ATTEST_ROUTE, SCHEDULE_DELEGATED_ADD_ROUTE, SCHEDULE_MANAGED_MUTATE_ROUTE,
    ]));
    expect(registered.some(service => service.path === larkToolLoopbackService('session-a', 17950).path)).toBe(false);
  });
  it('exchanges the challenge for the host proof, preserving current creator identity', async () => {
    let dataDir = '';
    const f = await fixture(async (service, request) => {
      expect(service.path).toBe(MANAGED_ORIGIN_ATTEST_ROUTE);
      const challenge = JSON.parse(request.body.toString());
      writeManagedOriginAttestationProof({ dataDir, proof: {
        domain: MANAGED_ORIGIN_PROOF_DOMAIN, version: 1, nonce: challenge.nonce,
        sessionId: challenge.sessionId, channelId: challenge.channelId, turnId: 'turn-live',
        callerOpenId: 'ou_current', larkAppId: 'cli_app', requiresCodexAppLedger: false,
        scheduleCreator: { ok: true, ownerUnionId: 'on_current' }, issuedAtMs: Date.now(),
      } });
      return { status: 200, headers: { 'content-type': 'application/json' },
        body: Buffer.from('{"ok":true,"callerOpenId":"ou_forged"}') };
    });
    dataDir = f.dataDir;
    const proof = await attestManagedOrigin({ context: { dataDir, sessionId: 'session-a',
      channelId: '77'.repeat(32), capability: 'ab'.repeat(32), ipcPortFallback: f.port } });
    expect(proof).toMatchObject({ turnId: 'turn-live', callerOpenId: 'ou_current',
      scheduleCreator: { ok: true, ownerUnionId: 'on_current' } });
  });
  it('forwards exact schedule bodies without elevating them and preserves daemon refusals', async () => {
    const received: Array<{ path: string; body: string; headers: Record<string, string> }> = [];
    const f = await fixture(async (_service, request) => {
      received.push({ path: request.path, body: request.body.toString(), headers: request.headers });
      return { status: request.path === SCHEDULE_MANAGED_MUTATE_ROUTE ? 403 : 200,
        headers: { 'content-type': 'application/json' }, body: Buffer.from('{"ok":false,"error":"caller_not_allowed"}') };
    });
    const body = '{ "sessionId": "session-a", "prompt": "原始 ?=& 参数", "originCapability": "fixture" }';
    const created = await f.post(SCHEDULE_DELEGATED_ADD_ROUTE, body);
    expect(created.status).toBe(200); await created.body?.cancel();
    expect(received[0]?.body).toBe(body);
    expect(received[0]?.headers.authorization).toBeUndefined();
    expect(received[0]?.headers['x-botmux-ipc-auth']).toBeUndefined();
    const refused = await f.post(SCHEDULE_MANAGED_MUTATE_ROUTE, body);
    expect(refused.status).toBe(403);
    expect(await refused.json()).toMatchObject({ error: 'caller_not_allowed' });
    const before = received.length;
    const elevated = await f.post(SCHEDULE_DELEGATED_ADD_ROUTE, body, {
      authorization: 'Bearer caller-owned', 'x-botmux-ipc-auth': 'caller-owned',
    });
    expect(elevated.status).toBe(403); await elevated.body?.cancel();
    const unrelated = await f.post('/api/schedules', body);
    expect(unrelated.status).toBe(403); await unrelated.body?.cancel();
    expect(received).toHaveLength(before);
  });
});
