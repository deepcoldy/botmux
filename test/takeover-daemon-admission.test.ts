import { readFileSync } from 'node:fs';
import ts from 'typescript';
import { describe, expect, it } from 'vitest';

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
