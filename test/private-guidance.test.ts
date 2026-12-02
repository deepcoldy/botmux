import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it, vi } from 'vitest';
import type { Session } from '../src/types.js';
import { privateGuidance, type GuidanceIo } from '../src/services/private-guidance.js';

it('shares the private discussion between entry points and publishes only the selected draft to its pinned topic', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'guidance-'));
  const session = { larkAppId: 'bot1', sessionId: 's', cliId: 'codex-app', chatId: 'oc_test',
    chatType: 'group', scope: 'chat', currentReplyTarget: { rootMessageId: 'om_a' } } as Session;
  const io: GuidanceIo = {
    conversation: async () => [{ role: 'assistant', text: 'native message' }],
    context: async topic => ({ question: 'question in ' + topic, history: ['original assistant reply'] }),
    generate: vi.fn(async () => ({ answer: 'private assessment', draft: 'public answer' })),
    publish: vi.fn(async () => 'receipt'),
  };
  const call = (input: unknown) => privateGuidance(dir, session, input, io);
  const first = await call({ op: 'open' });
  expect((await call({ op: 'inspect' })).conversation?.[0].text).toBe('native message');
  const submit = { op: 'ask', topic: first.topic, revision: first.revision, text: 'internal clue' };
  await call(submit);
  await vi.waitFor(async () => expect((await call({ op: 'open', topic: first.topic })).turns).toHaveLength(1));
  await expect(call(submit)).rejects.toThrow('刷新');
  session.currentReplyTarget!.rootMessageId = 'om_b';
  const other = await call({ op: 'open' });
  expect(other.turns).toEqual([]);
  await expect(call({ op: 'open', topic: 'om_unrelated' })).rejects.toThrow();
  const dashboard = await call({ op: 'open', topic: first.topic });
  await call({ op: 'ask', topic: first.topic, revision: dashboard.revision, text: 'second clue' });
  await vi.waitFor(async () => expect((await call({ op: 'open', topic: first.topic })).turns).toHaveLength(2));
  expect(vi.mocked(io.generate).mock.calls[1][0]).toContain('internal clue');
  expect(io.publish).not.toHaveBeenCalled();
  const latest = await call({ op: 'open', topic: first.topic });
  const sent = await call({ op: 'publish', topic: first.topic, revision: latest.revision });
  await call({ op: 'publish', topic: first.topic, revision: sent.revision });
  expect(io.publish).toHaveBeenCalledTimes(1);
  expect(io.publish).toHaveBeenCalledWith('om_a', 'public answer', latest.turns[1].id);
});
