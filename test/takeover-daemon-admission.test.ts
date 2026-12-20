import { readFileSync, mkdtempSync, writeFileSync, renameSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import ts from 'typescript';
import { afterEach, describe, expect, it } from 'vitest';
import { TakeoverIngress } from '../src/services/takeover-ingress.js';

// Execute the real daemon boundary, without starting its module-level services.
function entry(name: string, scope: Record<string, unknown>, oracle = false) {
  const source = ts.createSourceFile('daemon.ts', readFileSync(new URL(oracle
    ? './legacy-oracle/takeover-admission.txt' : '../src/daemon.ts', import.meta.url), 'utf8'),
    ts.ScriptTarget.Latest, true);
  const fn = source.statements.find(node => ts.isFunctionDeclaration(node) && node.name?.text === name);
  if (!fn) throw new Error(`Missing daemon entry ${name}`);
  const code = ts.transpileModule(fn.getText(source), { compilerOptions: { target: ts.ScriptTarget.ES2022 } }).outputText;
  return new Function(...Object.keys(scope), `${code}; return ${name};`)(...Object.values(scope));
}

const quarantineRoots: string[] = [];
afterEach(() => { for (const root of quarantineRoots.splice(0)) rmSync(root, { recursive: true, force: true }); });

for (const name of ['handleNewTopicAdmitted', 'handleThreadReplyAdmitted']) {
  describe(name, () => {
    it('holds enabled intake without entering protected reads or ordinary business effects', async () => {
      const effects: string[] = [];
      const input = { message: { content: '{"text":"code"}' } };
      const ctx = { larkAppId: 'cli_test', anchor: 'om_root', messageId: 'om_new' };
      const before = JSON.stringify([input, ctx]);
      const handle = entry(name, {
        tryTakeoverIngress: () => { effects.push('held'); return Promise.resolve(); },
        runProtectedHumanInboundRead: (_d: unknown, _c: unknown, work: () => Promise<void>) => {
          effects.push('protected-read'); return work();
        },
        [`${name}Inner`]: () => { effects.push('ordinary'); return Promise.resolve(); },
      });
      await handle(input, ctx);
      expect(effects).toEqual(['held']);
      expect(JSON.stringify([input, ctx])).toBe(before);
    });

    it('never falls through to ordinary handling when the ingress store read fails (P2-1)', async () => {
      const effects: string[] = [];
      const handle = entry(name, {
        tryTakeoverIngress: () => { throw new Error('file is not a database'); },
        runProtectedHumanInboundRead: () => { effects.push('protected-read'); return Promise.resolve(); },
        [`${name}Inner`]: () => { effects.push('ordinary'); return Promise.resolve(); },
      });
      await expect(handle({ message: {} }, { larkAppId: 'cli_test', anchor: 'a', messageId: 'm' }))
        .rejects.toThrow('file is not a database');
      expect(effects).toEqual([]);
    });

    it('post-quarantine safe sequence through the real entry keeps ordinary Inner at zero', async () => {
      const root = mkdtempSync(join(tmpdir(), 'takeover-q-entry-'));
      quarantineRoots.push(root);
      const appRoot = join(root, 'takeover', 'abc');
      const configPath = join(root, 'takeover.json');
      const sessionKey = JSON.stringify(['chat', 'om_root']);
      const data = { sender: { sender_id: { open_id: 'ou_s' } },
        message: { message_id: 'om_held', chat_id: 'oc', message_type: 'text', content: '{"text":"x"}' } };
      const ctx: any = { larkAppId: 'cli_q', chatId: 'oc', messageId: 'om_held', anchor: 'om_root', scope: 'chat' };
      const makeIngress = () => new TakeoverIngress({ appId: 'cli_q', root: appRoot, configPath,
        authorize: () => true, committed: () => false, send: async () => 'om', download: async () => {}, observe: () => {} });
      const enqueueHeld = (ing: TakeoverIngress) => ing.store.enqueue({ appId: 'cli_q', sessionKey,
        messageId: 'om_held', chatId: 'oc', senderId: 'ou_s', replyInThread: false, receivedAtMs: 1,
        rawEventJson: '{}', attachments: [] });

      // 1) Held while enabled, then quarantine moves the DB aside.
      writeFileSync(configPath, JSON.stringify({ version: 1, enabled: true }));
      const first = makeIngress();
      enqueueHeld(first);
      first.close();
      renameSync(join(appRoot, 'queue.sqlite'), join(appRoot, 'queue.sqlite.q'));

      // 2) Restart with enabled:true: redelivery re-holds (no Inner, has()=true).
      const rearmed = makeIngress();
      let innerCalls = 0;
      const handleWith = (ing: TakeoverIngress) => entry(name, {
        tryTakeoverIngress: (d: any, c: any) => ing.tryHandle(d, c),
        runProtectedHumanInboundRead: (_d: unknown, _c: unknown, work: () => Promise<void>) => work(),
        [`${name}Inner`]: () => { innerCalls += 1; return Promise.resolve(); },
      });
      await handleWith(rearmed)(data, ctx);
      expect(innerCalls).toBe(0);
      expect(rearmed.store.has({ appId: 'cli_q', sessionKey, messageId: 'om_held' })).toBe(true);
      rearmed.close();

      // 3) After the fresh DB knows the item, disabling then redelivering still holds.
      writeFileSync(configPath, JSON.stringify({ version: 1, enabled: false }));
      const off = makeIngress();
      await handleWith(off)(data, ctx);
      expect(innerCalls).toBe(0);
      off.close();
    });

    it.each(['chat', 'thread', 'p2p'])('is byte-equivalent to the frozen master wrapper while off (%s)', async scopeName => {
      const data = { message: { content: '{"text":"/queue keep $RAW unchanged\\n"}' } };
      const ctx = { scope: scopeName, larkAppId: 'cli_test', anchor: 'original',
        session: { cliId: 'hermes', model: 'brain', tokenBudget: 4096, history: ['original'] } };
      const run = async (oracle: boolean) => {
        const effects: string[] = [];
        const before = JSON.stringify([data, ctx]);
        const handle = entry(name, {
          tryTakeoverIngress: () => undefined,
          runProtectedHumanInboundRead: (d: unknown, c: unknown, work: () => Promise<void>) => {
            effects.push(JSON.stringify(['protected-read', d, c])); return work();
          },
          [`${name}Inner`]: (...args: unknown[]) => {
            effects.push(JSON.stringify(['ordinary', ...args]));
            return Promise.resolve();
          },
        }, oracle);
        const pending = handle(data, ctx, { original: true }, { parsed: 'raw' });
        effects.push('first-await');
        await pending;
        expect(JSON.stringify([data, ctx])).toBe(before);
        return Buffer.from(JSON.stringify(effects));
      };
      expect(await run(false)).toEqual(await run(true));
    });

    it('keeps off-mode arguments, serialized output and first-await ordering unchanged', async () => {
      const effects: string[] = [];
      const input = { message: { content: '{"text":"original token budget"}' } };
      const ctx = { session: { model: 'brain', tokenBudget: 4096, history: ['original'] } };
      const prepared = { original: true };
      const replay = { original: 'raw' };
      const current = () => true;
      let received: unknown[] = [];
      const handle = entry(name, {
        tryTakeoverIngress: () => undefined,
        runProtectedHumanInboundRead: (_d: unknown, _c: unknown, work: () => Promise<void>) => {
          effects.push('protected-read'); return work();
        },
        [`${name}Inner`]: (...args: unknown[]) => {
          received = args;
          effects.push(JSON.stringify(args.slice(0, 4)));
          return Promise.resolve();
        },
      });
      const pending = handle(input, ctx, prepared, replay, current);
      const expected = name === 'handleNewTopicAdmitted' ? [input, ctx] : [input, ctx, prepared, replay, current];
      expect(effects).toEqual(['protected-read', JSON.stringify(expected.slice(0, 4))]);
      await pending;
      expect(received).toEqual(expected);
      expect(received[0]).toBe(input);
      expect(received[1]).toBe(ctx);
      expect(JSON.stringify(ctx)).toBe('{"session":{"model":"brain","tokenBudget":4096,"history":["original"]}}');
    });
  });
}
