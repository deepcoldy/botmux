import { createHash } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import ts from 'typescript';
import { afterEach, describe, expect, it } from 'vitest';
import { sessionKey } from '../src/core/types.js';
import { TakeoverIngress } from '../src/services/takeover-ingress.js';
import { serializeByAnchor } from '../src/utils/anchor-serializer.js';

const cleanups: (() => void)[] = [];
afterEach(() => { for (const cleanup of cleanups.splice(0)) cleanup(); });
// Transitional behavioral seam: execute the actual daemon functions without
// starting its unrelated live services. Only external permission/transport ports
// and the surrounding session registry are supplied by the fixture.
function setup(send?: (id: string) => Promise<string>) {
  const root = mkdtempSync(join(tmpdir(), 'takeover-wiring-'));
  const ingress = new Map<string, TakeoverIngress>();
  cleanups.push(() => { for (const entry of ingress.values()) entry.close(); rmSync(root, { recursive: true, force: true }); });
  const session = { cliId: 'hermes', model: 'unchanged', tokenBudget: 4096, history: ['private previous turn'] };
  const sessions = new Map([[sessionKey('oc_test', 'cli_test'), { session }]]);
  const calls: unknown[][] = []; const effects: string[] = []; const logs: unknown[] = [];
  let allowed = true;
  const scope = { config: { session: { dataDir: root } }, createHash, join, TakeoverIngress,
    takeoverIngressByApp: ingress, activeSessions: sessions, sessionKey,
    getBot: () => ({ botOpenId: 'ou_self' }), isKnownPeerBot: () => false,
    evaluateTalk: (...args: unknown[]) => { calls.push(['human', ...args]); return { allowed }; },
    evaluateBotTalk: (...args: unknown[]) => { calls.push(['bot', ...args]); return { allowed }; },
    downloadMessageResource: async () => { effects.push('download'); },
    sendTakeoverNotice: async (target: { messageId: string }) => {
      effects.push('receipt'); return send ? send(target.messageId) : 'om_ack';
    },
    logger: { info: (v: unknown) => logs.push(v) },
    runProtectedHumanInboundRead: (_data: unknown, _ctx: unknown, work: () => unknown) => { effects.push('protected'); return work(); },
    handleNewTopicAdmittedInner: async () => { effects.push('ordinary-new'); },
    handleThreadReplyAdmittedInner: async () => { effects.push('ordinary-reply'); },
  };
  const names = ['hasDurablePrimaryInputCommit', 'activeTurnInputCommitted', 'getTakeoverIngress',
    'authorizeTakeoverIngress', 'tryTakeoverIngress', 'handleNewTopicAdmitted', 'handleThreadReplyAdmitted'];
  const source = ts.createSourceFile('daemon.ts', readFileSync(new URL('../src/daemon.ts', import.meta.url), 'utf8'), ts.ScriptTarget.Latest, true);
  const code = names.map(name => {
    const fn = source.statements.find(node => ts.isFunctionDeclaration(node) && node.name?.text === name);
    if (!fn) throw Error(`missing ${name}`);
    return ts.transpileModule(fn.getText(source), { compilerOptions: { target: ts.ScriptTarget.ES2022 } }).outputText;
  }).join('\n');
  const api = new Function(...Object.keys(scope), `${code}; return {${names.join(',')}};`)(...Object.values(scope));
  const enable = () => writeFileSync(join(root, 'takeover.json'), JSON.stringify({ version: 1, enabled: true }));
  return { api, calls, effects, logs, session, ingress, enable, deny: () => { allowed = false; } };
}
function input(id: string, bot = false, text = 'private new request') {
  return { sender: { sender_type: bot ? 'app' : 'user', sender_id: { open_id: 'ou_test', union_id: 'on_test', app_id: 'cli_sender' } },
    message: { message_id: id, chat_id: 'oc_test', message_type: 'text', content: JSON.stringify({ text }) } };
}
function ctx(id: string) { return { larkAppId: 'cli_test', messageId: id, chatId: 'oc_test', anchor: 'oc_test', scope: 'chat', chatType: 'group' }; }

describe('daemon composed takeover wiring', () => {
  for (const entry of ['handleNewTopicAdmitted', 'handleThreadReplyAdmitted']) {
    it(`${entry}: uses durable queue/receipt without touching protected reads, sessions or model effects`, async () => {
      const s = setup(); s.enable(); const before = JSON.stringify(s.session);
      await s.api[entry](input('om_new'), ctx('om_new'));
      expect(s.effects).toEqual(['receipt']);
      expect(s.ingress.get('cli_test')!.store.pending('cli_test', JSON.stringify(['chat', 'oc_test']))).toHaveLength(1);
      expect(JSON.stringify(s.session)).toBe(before);
      expect(JSON.stringify(s.logs)).not.toMatch(/private|ou_test|cli_sender|oc_test/);
      expect(s.logs).toHaveLength(2); // Actual start + completion telemetry.
    });
    it.each(['first request', '/status'])(`${entry}: does not hold the anchor during a slow %s response`, async text => {
      let accept!: (messageId: string) => void;
      const completion = new Promise<string>(resolve => { accept = resolve; });
      const started: string[] = [];
      const s = setup(id => { started.push(id); return completion; });
      s.enable();
      const anchor = `${entry}:${text}`;
      const first = serializeByAnchor(anchor, () => s.api[entry](input('om_first', false, text), ctx('om_first')), 0);
      const second = serializeByAnchor(anchor, () => s.api[entry](input('om_second'), ctx('om_second')), 0);
      try {
        // Drain only the serializer and handler microtasks; neither transport
        // has completed, and there is no capped-queue fallback in this path.
        for (let i = 0; i < 20; i++) await Promise.resolve();
        expect(started).toEqual(['om_first', 'om_second']);
        const store = s.ingress.get('cli_test')!.store;
        expect(store.pending('cli_test', JSON.stringify(['chat', 'oc_test'])).map(row => row.messageId))
          .toEqual(text === '/status' ? ['om_second'] : ['om_first', 'om_second']);
        expect(store.pendingReceipts('cli_test').map(row => row.messageId)).toContain('om_second');
      } finally {
        accept('om_ack');
        await Promise.all([first, second]);
      }
    });
    it(`${entry}: keeps ordinary first-await and token/session bytes while off`, async () => {
      const s = setup(); const before = JSON.stringify(s.session);
      const pending = s.api[entry](input('om_new'), ctx('om_new'));
      expect(s.effects).toEqual(['protected', entry.includes('NewTopic') ? 'ordinary-new' : 'ordinary-reply']);
      expect(s.calls).toEqual([]);
      await pending;
      expect(JSON.stringify(s.session)).toBe(before);
    });
  }
  it('uses human member union, never bot trust; pairs stamped bot app+union; refuses a revoked caller', async () => {
    const s = setup(); s.enable();
    await s.api.handleNewTopicAdmitted(input('om_human'), ctx('om_human'));
    await s.api.handleThreadReplyAdmitted(input('om_bot', true), ctx('om_bot'));
    expect(s.calls).toEqual([
      ['human', 'cli_test', 'oc_test', 'ou_test', undefined, 'on_test', 'group'],
      ['bot', 'cli_test', 'oc_test', 'ou_test', 'on_test', 'cli_sender'],
    ]);
    s.deny();
    await s.api.handleThreadReplyAdmitted(input('om_denied'), ctx('om_denied'));
    expect(s.effects).toEqual(['receipt', 'receipt']);
    expect(s.ingress.get('cli_test')!.store.pending('cli_test', JSON.stringify(['chat', 'oc_test']))).toHaveLength(2);
  });
});
