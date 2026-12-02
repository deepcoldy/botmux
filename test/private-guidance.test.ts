import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it, vi } from 'vitest';
import type { Session } from '../src/types.js';
import { privateGuidance, type GuidanceIo } from '../src/services/private-guidance.js';
import { guidanceCard } from '../src/im/lark/private-guidance-card.js';
import { composeDetail } from '../src/dashboard/session-card-model.js';
import { buildSessionsDetailCard } from '../src/im/lark/sessions-card.js';
import type { SessionRow } from '../src/core/dashboard-rows.js';

it('shares the private discussion between entry points and publishes only the selected draft to its pinned topic', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'guidance-'));
  const session = { larkAppId: 'bot1', sessionId: 's', cliId: 'codex-app', chatId: 'oc_test',
    chatType: 'group', scope: 'chat', currentReplyTarget: { rootMessageId: 'om_a' } } as Session;
  const io: GuidanceIo = {
    context: async topic => ({ question: 'question in ' + topic, history: ['original assistant reply'] }),
    generate: vi.fn(async () => ({ answer: 'private assessment', draft: 'public answer' })),
    publish: vi.fn(async () => 'receipt'),
  };
  const call = (input: unknown) => privateGuidance(dir, session, input, io);
  const first = await call({ op: 'open' });
  const submit = { op: 'ask', topic: first.topic, revision: first.revision, text: 'internal clue' };
  await call(submit);
  await vi.waitFor(async () => expect((await call({ op: 'open', topic: first.topic })).turns).toHaveLength(1));
  await expect(call(submit)).rejects.toThrow('刷新');
  session.currentReplyTarget!.rootMessageId = 'om_b';
  const other = await call({ op: 'open' });
  expect(other.turns).toEqual([]);
  await expect(call({ op: 'open', topic: 'om_unrelated' })).rejects.toThrow();
  const dashboard = await call({ op: 'open', topic: first.topic });
  expect(guidanceCard('s', 'owner', dashboard)).toContain('private assessment');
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

it('adds the action to the private dashboard list only', () => {
  const detail = composeDetail({ sessionId: 's', chatId: 'oc_test', chatType: 'group', cliId: 'codex-app', status: 'idle' } as SessionRow, Date.now());
  const opts = { invokerOpenId: 'operator', locale: 'zh' as const, nowMs: Date.now() };
  expect(buildSessionsDetailCard(detail, opts)).not.toContain('私下纠偏');
  expect(buildSessionsDetailCard(detail, { ...opts, scope: 'global' })).toContain('私下纠偏');
});
