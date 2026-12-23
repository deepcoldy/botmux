import { beforeEach, afterEach, expect, it, vi } from 'vitest';
import { createServer, request as httpRequest, type Server } from 'node:http';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { requestBytedcliActorAuthorization } from '../src/core/bytedcli-actor-authorization.js';
import { deliverAuthLink } from '../src/core/auth-link-delivery.js';
import { __resetProviderAuthForTest, LINK_RESEND_MS } from '../src/core/provider-auth-request.js';
import { askPlatformToAuthorize, __resetPlatformAuthorizationRequestForTest } from '../src/core/platform-authorization-request.js';
import { requestCredentialAuthorization } from '../src/platform/credential-request-client.js';
import { resolveBytedcliAuthority, type BytedcliAuthorityDependencies } from '../src/core/bytedcli-broker-authority.js';
import { BytedcliExecutor, type BytedcliFrozenAuthority } from '../src/core/bytedcli-executor.js';
import { BytedcliBroker } from '../src/core/bytedcli-broker.js';
import { BytedcliBrokerError } from '../src/core/bytedcli-broker-process.js';
import { parseBytedcliOperation } from '../src/core/bytedcli-operation-policy.js';
import { readProcessStartIdentity } from '../src/utils/process-identity.js';
import { BYTEDCLI_EXEC_SCHEMA, type BytedcliExecErrorCode } from '../src/cli/bytedcli-exec-protocol.js';

const roots: string[] = [], servers: Server[] = [], brokers: BytedcliBroker[] = [];
beforeEach(() => { vi.useFakeTimers(); vi.setSystemTime(1_000_000); __resetProviderAuthForTest(); __resetPlatformAuthorizationRequestForTest(); });
afterEach(async () => {
  vi.useRealTimers();
  for (const broker of brokers.splice(0)) await broker.close();
  for (const server of servers.splice(0)) { server.closeAllConnections(); await new Promise<void>(resolve => server.close(() => resolve())); }
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});
function gate<T = void>() { let release!: (value: T) => void; const promise = new Promise<T>(resolve => { release = resolve; }); return { promise, release }; }
function directory() { const root = mkdtempSync(join(tmpdir(), 'actor-auth-adversarial-')); roots.push(root); return root; }
const argv = ['codebase', 'mr', 'close', '42', '--repo', 'ns/repo'];
const operation = parseBytedcliOperation(argv);
async function fixture(source: 'local' | 'platform' | 'auto' = 'local') {
  const procStart = readProcessStartIdentity(process.pid)!;
  const ds: any = { session: { sessionId: 'session', status: 'active', backendType: 'pty' }, larkAppId: 'app', chatId: 'topic', workerGeneration: 1,
    worker: { pid: process.pid, killed: false }, localProcessAttestation: { backendType: 'pty', workerGeneration: 1, cliPid: process.pid, cliProcStart: procStart },
    managedTurnOrigin: { capability: 'ca'.repeat(32), turnId: 'turn', identityTurnId: 'identity',
      trustedCaller: { senderType: 'user', requestUserOpenId: 'ou_person' }, callerOpenId: 'ou_person', preexistingProcessIdentities: [`${process.pid}:${procStart}`] } };
  let config = { larkAppId: 'app', triggerUserAuth: { enabled: true, capabilities: ['bytecloud'] as 'bytecloud'[],
    bytecloudExecution: 'read-machine-write-actor' as const, credentialSource: source } };
  let binding = source === 'local' ? undefined : 'bound';
  const authorityDeps: BytedcliAuthorityDependencies = { daemonBootId: 'boot', dataDir: directory(), findSession: id => id === 'session' ? ds : undefined,
    policy: () => config.triggerUserAuth, contains: () => true, canTalk: () => true,
    identity: async (_app, id) => ({ openId: id, email: 'person@example.test' }), unionIdentity: async () => undefined,
    schedule: () => undefined, authEpoch: () => 0, bindingKey: () => binding };
  const admitted = await resolveBytedcliAuthority(authorityDeps, 'session', { pid: process.pid, procStart }, operation);
  if (!admitted.ok) throw new Error(admitted.errorCode);
  const authority = admitted.authority, controller = new AbortController();
  const deliveries: { to: string; text: string }[] = [], notes: string[] = [];
  const local = { bytedcliAuthorized: vi.fn(async () => false as boolean | 'unknown'), startBytedcliLogin: vi.fn(async () => ({
    state: 'challenge' as const, challenge: { authUrl: 'https://auth.example.com/device?code=private', completeToken: 'private' },
  })) };
  const sendDirect = vi.fn(async (to: string, text: string) => { deliveries.push({ to, text }); });
  const platformPost = vi.fn(async () => ({ status: 200, json: { ok: true, status: 'sent', deduped: false }, headers: {} }));
  const deps = { botConfig: () => config, bindingKey: () => binding, platformPage: () => binding ? 'https://platform.example.com/credentials' : null,
    locale: 'zh' as const, chatId: ds.chatId, local,
    deliver: (text: string, command: string, isCurrent: () => boolean) => deliverAuthLink({ privateChat: false, openId: authority.personalAuthOpenId,
      text, privateCommand: command, isCurrent, sendDirect, replyInPlace: async text => { if (isCurrent()) notes.push(text); } }),
    askPlatform: (args: any) => askPlatformToAuthorize(args, { unionIdFor: async () => 'on_person',
      request: request => requestCredentialAuthorization(request, { binding: { platformUrl: 'https://platform.example.com', machineId: 'machine', machineToken: 'machine-secret' },
        http: { post: platformPost as any } }) }),
  };
  return { ds, authority, authorityDeps, controller, deps, local, sendDirect, platformPost, deliveries, notes,
    ask: (auth: BytedcliFrozenAuthority = authority) => requestBytedcliActorAuthorization(auth, controller.signal, deps),
    change: (kind: 'turn' | 'policy' | 'binding') => {
      if (kind === 'turn') ds.managedTurnOrigin.identityTurnId = 'successor';
      if (kind === 'policy') config = { ...config, triggerUserAuth: { ...config.triggerUserAuth, credentialSource: 'platform' } };
      if (kind === 'binding') binding = 'rebound';
    } };
}
async function brokerFor(f: Awaited<ReturnType<typeof fixture>>, maxPreauth = 64, leaseError: BytedcliExecErrorCode = 'actor_auth_required') {
  let upstreamWrites = 0;
  const executor = new BytedcliExecutor({ privateRoot: directory(), trustedCli: async () => { throw new Error('discovery must not run without a lease'); },
    leases: { actor: async () => { throw new BytedcliBrokerError(leaseError); }, machine: async () => { throw new Error('unexpected machine'); } },
    audit: { append: async () => undefined }, run: async () => { upstreamWrites++; return { stdout: Buffer.alloc(0), stderr: Buffer.alloc(0), exitCode: 0 }; } });
  const broker = new BytedcliBroker({ executor, maxPreauth, deadlineMs: 20_000, findSession: f.authorityDeps.findSession,
    authority: (session, peer, op, context) => resolveBytedcliAuthority(f.authorityDeps, session, peer, op, context),
    requestActorAuthorization: input => requestBytedcliActorAuthorization(input.authority, input.signal, f.deps) });
  brokers.push(broker);
  const server = createServer((req, res) => { void broker.handle(req, res); });
  servers.push(server); await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  const port = (server.address() as { port: number }).port;
  const post = (id: string) => new Promise<any>((resolve, reject) => {
    const body = JSON.stringify({ schema: BYTEDCLI_EXEC_SCHEMA, sessionId: 'session', requestId: id, argv });
    const req = httpRequest({ hostname: '127.0.0.1', port, method: 'POST', path: '/api/bytedcli-exec', agent: false,
      headers: { 'content-type': 'application/json', 'content-length': Buffer.byteLength(body) } }, res => {
      let text = ''; res.on('data', data => { text += data; }); res.on('end', () => resolve({ status: res.statusCode, body: JSON.parse(text) }));
    }); req.on('error', reject); req.end(body);
  });
  return { broker, post, upstreamWrites: () => upstreamWrites };
}

it.each(['turn', 'policy', 'binding', 'abort'] as const)('does not publish a challenge after %s changes during login creation', async kind => {
  const f = await fixture(), entered = gate(), held = gate<Awaited<ReturnType<typeof f.local.startBytedcliLogin>>>();
  f.local.startBytedcliLogin.mockImplementationOnce(() => { entered.release(); return held.promise; });
  const pending = f.ask(); await entered.promise;
  if (kind === 'abort') f.controller.abort(); else f.change(kind);
  held.release({ state: 'challenge', challenge: { authUrl: 'https://auth.example.com/stale', completeToken: 'private' } });
  expect(await pending).toEqual({ status: 'unavailable' }); expect(f.deliveries).toEqual([]); expect(f.notes).toEqual([]);
});

it('keeps a delivery accepted before an acknowledgement failure claimed until the retry window expires', async () => {
  const f = await fixture(); let accepted = 0;
  f.sendDirect.mockImplementation(async () => { accepted++; throw new Error('accepted, acknowledgement lost'); });
  expect(await f.ask()).toEqual({ status: 'undeliverable' });
  await vi.advanceTimersByTimeAsync(LINK_RESEND_MS - 1);
  expect(await f.ask()).toEqual({ status: 'undeliverable' }); expect(accepted).toBe(1);
  await vi.advanceTimersByTimeAsync(1);
  expect(await f.ask()).toEqual({ status: 'undeliverable' }); expect(accepted).toBe(2); expect(f.notes.join('')).not.toContain('https://auth.example.com');
});

it('does not repeat a platform card request after acceptance with a lost HTTP acknowledgement', async () => {
  const f = await fixture('platform'); let accepted = 0;
  f.platformPost.mockImplementation(async () => { accepted++; throw new Error('platform accepted the card request; response lost'); });
  expect(await f.ask()).toEqual({ status: 'unavailable' });
  expect(await f.ask()).toEqual({ status: 'unavailable' });
  expect(accepted).toBe(1); expect(f.deliveries).toEqual([]);
});

it('keeps notification provider work inside the broker concurrency budget after business lease refusal', async () => {
  const f = await fixture(), firstEntered = gate(), secondEntered = gate(), held = gate<boolean>(); let readers = 0;
  f.local.bytedcliAuthorized.mockImplementation(() => { readers++; if (readers === 1) firstEntered.release(); else secondEntered.release(); return held.promise; });
  const server = await brokerFor(f, 1), first = server.post('first'); await firstEntered.promise;
  const second = server.post('second'); await Promise.race([secondEntered.promise, second]);
  try { expect(readers).toBe(1); } finally { held.release(false); await Promise.all([first, second]); }
  expect(server.upstreamWrites()).toBe(0);
});

it('a timed-out union lookup cannot dispatch a late platform request after a retry has already sent the card', async () => {
  const f = await fixture('platform'), entered = gate(), held = gate<string>(); let lookups = 0;
  f.deps.askPlatform = args => askPlatformToAuthorize(args, {
    unionIdFor: async () => { if (++lookups === 1) { entered.release(); return held.promise; } return 'on_person'; },
    request: request => requestCredentialAuthorization(request, { binding: { platformUrl: 'https://platform.example.com', machineId: 'machine', machineToken: 'machine-secret' },
      http: { post: f.platformPost as any } }),
  });
  const pending = f.ask(); await entered.promise;
  await vi.advanceTimersByTimeAsync(15_000); expect(await pending).toEqual({ status: 'unavailable' });
  expect(await f.ask()).toEqual({ status: 'delivered' }); expect(f.platformPost).toHaveBeenCalledOnce();
  held.release('on_person');
  // The public timeout has settled; drain the separately owned late lookup
  // continuation and its immediate fake transport work before counting writes.
  for (let tick = 0; tick < 100; tick++) await Promise.resolve();
  expect(f.platformPost).toHaveBeenCalledOnce();
});

it('broker deadline response does not release an unfinished notification provider into another request', async () => {
  const f = await fixture(), entered = gate(), secondEntered = gate(), held = gate<boolean>(); let readers = 0;
  f.local.bytedcliAuthorized.mockImplementation(() => { readers++; if (readers === 1) entered.release(); else secondEntered.release(); return held.promise; });
  const server = await brokerFor(f, 1), first = server.post('deadline'); await entered.promise;
  await vi.advanceTimersByTimeAsync(20_000);
  expect((await first).body).toMatchObject({ outcome: 'rejected', errorCode: 'timeout' });
  const second = server.post('after-deadline'); await Promise.race([secondEntered.promise, second]);
  try { expect(readers).toBe(1); } finally { held.release(false); await second; }
  expect(server.upstreamWrites()).toBe(0);
});

it('reports only notification status and preserves the missing-lease business refusal without executing a write', async () => {
  const f = await fixture(), server = await brokerFor(f);
  const result = await server.post('ordinary');
  expect(result.body).toMatchObject({ outcome: 'rejected', errorCode: 'actor_auth_required', exitCode: 77 });
  expect(Buffer.from(result.body.stderrBase64, 'base64').toString()).toContain('authorization=delivered');
  expect(JSON.stringify(result.body)).not.toMatch(/https:|machine-secret|completeToken|private/);
  expect(f.deliveries.map(delivery => delivery.to)).toEqual(['ou_person']); expect(server.upstreamWrites()).toBe(0);
});

it.each(['authorization_revoked', 'actor_identity_unverified', 'region_auth_required', 'executor_unavailable'] as const)('does not initiate login for the distinct lease failure %s', async code => {
  const f = await fixture(), server = await brokerFor(f, 64, code);
  const result = await server.post('distinct-failure');
  expect(result.body).toMatchObject({ outcome: 'rejected', errorCode: code });
  expect(f.local.bytedcliAuthorized).not.toHaveBeenCalled(); expect(f.local.startBytedcliLogin).not.toHaveBeenCalled(); expect(f.deliveries).toEqual([]);
});

it('unknown provider state does not become a new local login or expose details to the broker caller', async () => {
  const f = await fixture(); f.local.bytedcliAuthorized.mockResolvedValue('unknown'); const server = await brokerFor(f);
  const result = await server.post('unknown-provider');
  expect(result.body).toMatchObject({ outcome: 'rejected', errorCode: 'actor_auth_required' });
  expect(f.local.startBytedcliLogin).not.toHaveBeenCalled(); expect(f.deliveries).toEqual([]);
});

it('provider login exceptions preserve the refusal while provider error text stays outside the caller response', async () => {
  const f = await fixture(); f.local.startBytedcliLogin.mockRejectedValue(new Error('https://auth.example.com/device?token=private'));
  const server = await brokerFor(f), result = await server.post('provider-error');
  expect(result.body).toMatchObject({ outcome: 'rejected', errorCode: 'actor_auth_required' });
  expect(Buffer.from(result.body.stderrBase64, 'base64').toString()).toContain('authorization=unavailable');
  expect(JSON.stringify(result.body)).not.toMatch(/https:|token=|private/); expect(f.deliveries).toEqual([]);
});
