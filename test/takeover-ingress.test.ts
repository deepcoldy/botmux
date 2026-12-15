import { mkdtempSync, existsSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { afterEach, describe, expect, it } from 'vitest';
import { TakeoverIngress, type TakeoverIngressOptions } from '../src/services/takeover-ingress.js';
import { recordDurableAdmissionReceipt } from '../src/services/durable-primary-turn-admission.js';

const roots: string[] = [];
const services: TakeoverIngress[] = [];
afterEach(() => { for (const service of services.splice(0)) service.close(); for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }); });
function setup(ports?: Pick<TakeoverIngressOptions, 'send' | 'observe'>) {
  const root = mkdtempSync(join(tmpdir(), 'takeover-ingress-')); roots.push(root);
  const configPath = join(root, 'takeover.json');
  let now = 1000; let allowed = true; let committed = false;
  const calls: { text: string; uuid: string; started: number }[] = [];
  const options = { appId: 'cli_test', root: join(root, 'state'), configPath, now: () => now,
    authorize: () => allowed, committed: () => committed,
    send: async (_target: unknown, text: string, uuid: string) => { calls.push({ text, uuid, started: now }); return 'om_receipt'; },
    download: async () => {},
    ...ports,
  };
  const create = () => { const service = new TakeoverIngress(options); services.push(service); return service; };
  const mode = (enabled: boolean) => { now += 60_000; writeFileSync(configPath, JSON.stringify({ version: 1, enabled })); };
  return { root, configPath, calls, create, mode, time: () => now,
    deny: () => { allowed = false; }, commit: () => { committed = true; } };
}
function event(id: string, text = 'original request') {
  return { sender: { sender_type: 'user', sender_id: { open_id: 'ou_test' } },
    message: { message_id: id, chat_id: 'oc_test', message_type: 'text', content: JSON.stringify({ text }) } };
}
function route(id: string) { return { larkAppId: 'cli_test', chatId: 'oc_test', messageId: id, scope: 'chat', anchor: 'oc_test' }; }

describe('composed takeover ingress', () => {
  it('is synchronous inert fallthrough while off, without reading the event or creating state', async () => {
    const s = setup(); const ingress = s.create();
    expect(ingress.tryHandle(new Proxy({}, { get() { throw Error('must not parse'); } }), route('om_1'))).toBeUndefined();
    await ingress.maintain();
    expect(existsSync(join(s.root, 'state'))).toBe(false);
    expect(s.calls).toEqual([]);
  });
  it('E2: reopens the queue, holds an off-mode duplicate, and preserves original content and FIFO', async () => {
    const s = setup(); s.mode(true); const first = s.create();
    await first.tryHandle(event('om_1'), route('om_1'));
    await first.tryHandle(event('om_2', 'second'), route('om_2'));
    first.close(); s.mode(false); const restarted = s.create();
    expect(restarted.tryHandle(event('om_1', 'changed redelivery'), route('om_1'))).toBeInstanceOf(Promise);
    await restarted.maintain();
    expect(restarted.tryHandle(event('om_new'), route('om_new'))).toBeUndefined();
    const rows = restarted.store.pending('cli_test', JSON.stringify(['chat', 'oc_test']));
    expect(rows.map(row => row.messageId)).toEqual(['om_1', 'om_2']);
    expect(JSON.parse(rows[0].rawEventJson).message.content).toBe(event('om_1').message.content);
    expect(s.calls).toHaveLength(2);
  });
  it('E1/E4: starts receipt within 5 seconds of durable intake, leaves ordinary session bytes unchanged', async () => {
    const s = setup(); s.mode(true); const ingress = s.create();
    const ctx = { ...route('om_1'), session: { cliId: 'hermes', model: 'original', tokenBudget: 4096, history: ['unmodified'] } };
    recordDurableAdmissionReceipt(ctx, s.time() - 4500);
    const before = JSON.stringify(ctx);
    await ingress.tryHandle(event('om_1'), ctx);
    expect(s.calls[0].started - (s.time() - 4500)).toBeLessThanOrEqual(5000);
    expect(ingress.store.pending('cli_test', JSON.stringify(['chat', 'oc_test']))[0].receivedAtMs).toBe(s.time() - 4500);
    expect(JSON.stringify(ctx)).toBe(before);
    s.mode(false);
    expect(ingress.tryHandle(event('om_new'), { ...ctx, messageId: 'om_new' })).toBeUndefined();
    expect(JSON.stringify(ctx)).toBe(before);
  });
  it('bounds degraded first-attempt work without losing or blocking the durable retry', async () => {
    let release!: (messageId: string) => void;
    const completion = new Promise<string>(resolve => { release = resolve; });
    const started: { id: string; uuid: string }[] = [];
    const deferred: string[] = [];
    const s = setup({
      send: async (target, _text, uuid) => { started.push({ id: target.messageId, uuid }); return completion; },
      observe: event => { if (event.outcome === 'overloaded') deferred.push(event.dutyId!); },
    });
    s.mode(true);
    const ingress = s.create();
    const id = 'om_overflow';
    const overflow = { ...route(id), anchor: 'oc_overflow' };
    const pending = Array.from({ length: 1024 }, (_, i) => {
      const messageId = `om_${i}`;
      return ingress.tryHandle(event(messageId), { ...route(messageId), anchor: `oc_${i}` });
    });
    pending.push(ingress.tryHandle(event(id), overflow));
    try {
      expect(started).toHaveLength(1024);
      expect(started.some(call => call.id === id)).toBe(false);
      const key = { appId: 'cli_test', sessionKey: JSON.stringify(['chat', overflow.anchor]), messageId: id };
      const debt = ingress.store.pendingReceipt(key)!;
      expect(deferred).toEqual([debt.receiptId]);
      // The same key can use the separate debt lane, even while the original
      // first-attempt ports are still blocked. A second retry joins that flight.
      pending.push(ingress.tryHandle(event(id), overflow), ingress.tryHandle(event(id), overflow));
      expect(started.filter(call => call.id === id)).toEqual([{ id, uuid: debt.receiptId }]);
    } finally {
      release('om_ack');
      await Promise.all(pending);
    }
  });

  it('never discloses queue state or stores input for an unauthorized session', async () => {
    const s = setup(); s.mode(true); s.deny(); const ingress = s.create();
    await ingress.tryHandle(event('om_1', '/status'), route('om_1'));
    await ingress.tryHandle(event('om_2'), route('om_2'));
    expect(s.calls).toEqual([]);
    expect(existsSync(join(s.root, 'state'))).toBe(false);
  });
  it('does not requeue an already committed ordinary turn or synthetic continuation', async () => {
    const s = setup(); s.mode(true); const ingress = s.create(); s.commit();
    expect(ingress.tryHandle(event('om_1'), route('om_1'))).toBeUndefined();
    expect(ingress.tryHandle({}, { ...route('synthetic'), completionProposalContinuation: true })).toBeUndefined();
    expect(s.calls).toEqual([]);
  });
  it('queries only the exact authorized session, treats /queue as a request, and does not leak payloads', async () => {
    const s = setup(); s.mode(true); const ingress = s.create();
    await ingress.tryHandle(event('om_1', '/queue secret'), route('om_1'));
    await ingress.tryHandle(event('om_status', '/status'), route('om_status'));
    expect(s.calls[1].text).toContain('队列深度：1');
    expect(s.calls[1].text).toContain('未知');
    expect(s.calls[1].text).not.toMatch(/secret|ou_test|cli_test|oc_test/);
    expect(ingress.store.pending('cli_test', JSON.stringify(['chat', 'oc_test']))).toHaveLength(1);
    expect(JSON.parse(readFileSync(s.configPath, 'utf8')).enabled).toBe(true);
  });
});
