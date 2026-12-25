import { beforeEach, afterEach, expect, it, vi } from 'vitest';
import { authLinkDeliverer } from '../src/core/dashboard-ipc-server.js';
import { registerBot, __testOnly_resetBotRegistry } from '../src/bot-registry.js';
import { executeWithLarkGate, __testOnly_resetLarkGate } from '../src/im/lark/api-gate.js';
import { requestBytedcliActorAuthorization } from '../src/core/bytedcli-actor-authorization.js';
import { __resetProviderAuthForTest, __providerAuthTrackedForTest } from '../src/core/provider-auth-request.js';

beforeEach(() => {
  vi.useFakeTimers(); vi.setSystemTime(1_000_000); __testOnly_resetLarkGate(); __resetProviderAuthForTest();
  vi.stubEnv('BOTMUX_LARK_QPS', '1'); vi.stubEnv('BOTMUX_LARK_GATE_RETRY_MAX_ATTEMPTS', '0');
});
afterEach(() => { vi.restoreAllMocks(); vi.useRealTimers(); vi.unstubAllEnvs(); __testOnly_resetLarkGate(); __resetProviderAuthForTest(); __testOnly_resetBotRegistry(); });
async function waitForQueuedGate(timer: ReturnType<typeof vi.spyOn>) {
  const refillPeriod = 1000 / Number(process.env.BOTMUX_LARK_QPS);
  for (let tick = 0; tick < 1000; tick++) {
    if (timer.mock.calls.some(call => call[1] === refillPeriod)) return;
    await Promise.resolve();
  }
  throw new Error('provider write did not enter the rate-limit queue');
}
async function waitForRetry(timer: ReturnType<typeof vi.spyOn>): Promise<number> {
  for (let tick = 0; tick < 1000; tick++) {
    const backoff = timer.mock.calls.map(call => call[1]).find((delay): delay is number => typeof delay === 'number' && delay > 0);
    if (backoff !== undefined) return backoff;
    await Promise.resolve();
  }
  throw new Error('provider write did not enter the retry backoff');
}
function fixture() {
  let phase: 'old' | 'new' = 'old';
  const writes: string[] = [];
  const create = vi.fn(async (_input: any) => { writes.push('dm'); return { code: 0, data: { message_id: 'dm' } }; });
  const request = vi.fn(async () => { writes.push('ephemeral'); return { code: 0, data: { message_id: 'ephemeral' } }; });
  const cfg: any = { larkAppId: 'app', larkAppSecret: 'fake-secret', cliId: 'codex', triggerUserAuth: { enabled: true, capabilities: ['bytecloud'], bytecloudExecution: 'read-machine-write-actor', credentialSource: 'local' } };
  registerBot(cfg).client = { request, im: { v1: { message: { create } } } } as any;
  const ds: any = { session: { sessionId: 'session' }, larkAppId: 'app', chatId: 'chat', chatType: 'topic' };
  const authority = (which: 'old' | 'new'): any => ({ botAppId: 'app', executionIdentity: 'actor', personalAuthOpenId: 'ou_person',
    actor: { credentialOpenId: 'ou_person', source: 'local' }, current: () => phase === which ? undefined : 'execution_stale' });
  const ask = (which: 'old' | 'new') => requestBytedcliActorAuthorization(authority(which), undefined, {
    botConfig: () => cfg, bindingKey: () => undefined, platformPage: () => null,
    local: { bytedcliAuthorized: async () => false, startBytedcliLogin: async () => ({ state: 'challenge', challenge: { authUrl: 'https://auth.example.com/device?code=private', completeToken: 'private' } }) },
    deliver: (text, command, current, card) => authLinkDeliverer(ds, cfg, 'ou_person', 'bytedcli', undefined, current, true)(text, command, card),
  });
  return { ask, create, request, writes, replaceTurn: () => { phase = 'new'; } };
}
it('releases an authorization delivery claim when a queued direct-message write is cancelled before reaching the provider', async () => {
  const f = fixture(); await executeWithLarkGate('app', 'consume-first-token', async () => undefined);
  const timer = vi.spyOn(globalThis, 'setTimeout');
  const old = f.ask('old'); await waitForQueuedGate(timer); f.replaceTurn();
  await vi.advanceTimersByTimeAsync(1000); await old;
  expect(f.writes).toEqual([]);
  const next = f.ask('new'); await vi.advanceTimersByTimeAsync(1000);
  expect(await next).toEqual({ status: 'delivered' }); expect(f.writes).toEqual(['dm']);
  expect(f.create.mock.calls[0][0].data).toMatchObject({ receive_id: 'ou_person', msg_type: 'interactive' });
  const content = JSON.parse(f.create.mock.calls[0][0].data.content);
  expect(content.schema).toBe('2.0');
  expect(content.body.elements.find((element: any) => element.tag === 'button').behaviors)
    .toEqual([{ type: 'open_url', default_url: 'https://auth.example.com/device?code=private' }]);
});
it('checks the queued ephemeral write after a definitive direct-message refusal and preserves link privacy after turn replacement', async () => {
  const f = fixture(); f.create.mockImplementationOnce(async () => ({ code: 10003, data: { message_id: '' } }));
  const timer = vi.spyOn(globalThis, 'setTimeout');
  const old = f.ask('old'); await waitForQueuedGate(timer); f.replaceTurn();
  await vi.advanceTimersByTimeAsync(1000); await old;
  expect(f.request).not.toHaveBeenCalled();
});
it('retains the delivery claim when an earlier direct-message write was accepted with a lost acknowledgement before queued ephemeral cancellation', async () => {
  const f = fixture(); let accepted!: () => void; const acknowledged = new Promise<void>(resolve => { accepted = resolve; });
  f.create.mockImplementationOnce(async () => { f.writes.push('accepted-dm'); accepted(); throw new Error('accepted, response lost'); });
  const timer = vi.spyOn(globalThis, 'setTimeout');
  const old = f.ask('old'); await acknowledged; await waitForQueuedGate(timer); f.replaceTurn();
  await vi.advanceTimersByTimeAsync(1000); await old;
  expect(f.request).not.toHaveBeenCalled(); expect(f.writes).toEqual(['accepted-dm']);
  const next = f.ask('new'); await vi.advanceTimersByTimeAsync(1000);
  expect(await next).toEqual({ status: 'undeliverable' }); expect(f.writes).toEqual(['accepted-dm']);
});
it('retains the delivery claim when turn replacement cancels a direct-message retry after a transient response', async () => {
  vi.stubEnv('BOTMUX_LARK_QPS', '1000'); vi.stubEnv('BOTMUX_LARK_GATE_RETRY_MAX_ATTEMPTS', '1');
  const f = fixture();
  f.create.mockImplementationOnce(async () => { f.writes.push('transient-dm'); return { code: 230049, msg: 'message is being sent' }; });
  const timer = vi.spyOn(globalThis, 'setTimeout');
  const old = f.ask('old'); const backoff = await waitForRetry(timer);
  expect(f.writes).toEqual(['transient-dm']);
  f.replaceTurn(); await vi.advanceTimersByTimeAsync(backoff);
  expect(await old).toEqual({ status: 'undeliverable' });
  expect(__providerAuthTrackedForTest()).toBe(1);
  expect(f.writes).toEqual(['transient-dm']); expect(f.request).not.toHaveBeenCalled();
  expect(await f.ask('new')).toEqual({ status: 'undeliverable' });
  expect(f.create).toHaveBeenCalledTimes(1); expect(f.writes).toEqual(['transient-dm']);
});
it('retains the delivery claim when turn replacement cancels an ephemeral-card retry after a transient response', async () => {
  vi.stubEnv('BOTMUX_LARK_QPS', '1000'); vi.stubEnv('BOTMUX_LARK_GATE_RETRY_MAX_ATTEMPTS', '1');
  const f = fixture();
  f.create.mockImplementationOnce(async () => { f.writes.push('refused-dm'); return { code: 10003, data: { message_id: '' } }; });
  f.request.mockImplementationOnce(async () => { f.writes.push('transient-ephemeral'); return { code: 230049, msg: 'message is being sent' }; });
  const timer = vi.spyOn(globalThis, 'setTimeout');
  const old = f.ask('old'); const backoff = await waitForRetry(timer);
  expect(f.writes).toEqual(['refused-dm', 'transient-ephemeral']);
  f.replaceTurn(); await vi.advanceTimersByTimeAsync(backoff);
  expect(await old).toEqual({ status: 'undeliverable' });
  expect(__providerAuthTrackedForTest()).toBe(1);
  expect(f.writes).toEqual(['refused-dm', 'transient-ephemeral']);
  expect(await f.ask('new')).toEqual({ status: 'undeliverable' });
  expect(f.create).toHaveBeenCalledTimes(1); expect(f.request).toHaveBeenCalledTimes(1);
  expect(f.writes).toEqual(['refused-dm', 'transient-ephemeral']);
});
