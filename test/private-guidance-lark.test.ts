import { productionFunction } from './helpers/codex-async-answer-function-harness.js';
import { randomUUID } from 'node:crypto';
import { expect, it, vi } from 'vitest';
import { hasDutyPublishPermission } from '../src/utils/duty-turn.js';
import type { Session } from '../src/types.js';
import { decideDashboardAuth } from '../src/dashboard/auth.js';
import { handlePrivateGuidance } from '../src/services/private-guidance-lark.js';
import * as lark from '../src/im/lark/client.js';

vi.mock('../src/im/lark/client.js', () => ({
  getMessageDetail: vi.fn(async () => ({ items: [{ chat_id: 'oc_group', msg_type: 'text', body: { content: '{"text":"original question"}' } }] })),
  listThreadMessages: vi.fn(async () => []),
  replyMessage: vi.fn(async () => 'om_receipt'),
  resolveUserUnionId: vi.fn(async () => ({ unionId: 'on_staff' })),
}));
const live = vi.hoisted(() => new Map());
const guide = vi.hoisted(() => vi.fn(async () => 'delivered'));
const dispatch = vi.hoisted(() => vi.fn());
const publish = vi.hoisted(() => vi.fn(async () => 'om_receipt'));
const serialChat = 'oc_serial';
vi.mock('../src/core/worker-pool.js', () => ({
  getActiveSessionsRegistry: () => live,
  findActiveBySessionId: (id: string) => live.get(id), publishDutyReply: publish, guideCodexAppQueue: guide,
}));
vi.mock('../src/core/trigger-session.js', () => ({ triggerSessionTurn: dispatch }));
vi.mock('../src/bot-registry.js', async original => ({
  ...await original<typeof import('../src/bot-registry.js')>(),
  getDashboardAdminOpenIds: () => ['ou_staff'], getBot: () => ({ config: { groupSerialInput: { [serialChat]: true } } }),
}));

it('keeps internal turns off the group transport and publishes only the selected draft', async () => {
  const session = { sessionId: randomUUID(), chatType: 'group', chatId: 'oc_group', cliId: 'codex-app',
    larkAppId: 'app', rootMessageId: 'om_original', cliSessionId: randomUUID(), cliInstanceBinding: { codexHome: '/fixture' } } as Session;
  live.set(session.sessionId, { session, larkAppId: 'app' });
  dispatch.mockResolvedValue({ ok: true, output: { content: JSON.stringify({ answer: 'staff only', draft: 'answer for group' }) } });
  expect(decideDashboardAuth({ method: 'POST', pathname: '/api/sessions/s/private-guidance', hasTokenParam: false,
    presentedToken: undefined, activeToken: 'admin' }).kind).toBe('deny401');
  await expect(handlePrivateGuidance(session, { op: 'open' }, 'on_member')).rejects.toThrow('值班人员');
  expect(lark.getMessageDetail).not.toHaveBeenCalled();
  const opened = await handlePrivateGuidance(session, { op: 'open' }, 'on_staff');
  if (!('revision' in opened)) throw new Error('missing conversation');
  await handlePrivateGuidance(session, { op: 'ask', text: 'internal clue', revision: opened.revision }, 'on_staff');
  await vi.waitFor(() => expect(dispatch).toHaveBeenCalledOnce());
  expect(lark.replyMessage).not.toHaveBeenCalled();
  const same = await handlePrivateGuidance(session, { op: 'open',  }, 'on_staff');
  if (!('turns' in same)) throw new Error('missing conversation');
  expect(dispatch.mock.calls[0][0]).toMatchObject({ target: { sessionId: session.sessionId }, options: { steer: true, waitForFinalOutput: true } });
  expect(same.turns[0].input).toBe('internal clue');
  await handlePrivateGuidance(session, { op: 'publish', revision: same.revision }, 'on_staff');
  expect(publish).toHaveBeenCalledExactlyOnceWith(session.sessionId, 'answer for group', same.turns[0].id, undefined, expect.any(Function));
});

it('returns history replies to the operator and publishes exactly the earlier answer selected', async () => {
  const session = { sessionId: randomUUID(), chatType: 'group', chatId: 'oc_group', cliId: 'codex-app',
    larkAppId: 'app', cliSessionId: randomUUID() } as Session;
  live.set(session.sessionId, { session, larkAppId: 'app' });
  const call = (body: object) => handlePrivateGuidance(session, body);
  const open = async () => {
    const view = await call({ op: 'open' });
    if (!('turns' in view)) throw new Error('missing history');
    return view;
  };
  publish.mockClear();
  for (const answer of ['first private answer', 'second private answer']) {
    dispatch.mockResolvedValueOnce({ ok: true, output: { content: answer } });
    await call({ op: 'append', text: 'a private clue', revision: (await open()).revision });
    await vi.waitFor(async () => expect((await open()).turns.at(-1)?.answer).toBe(answer));
  }
  const [request, , internal] = dispatch.mock.lastCall!;
  expect(request).toMatchObject({ actor: 'owner', target: { sessionId: session.sessionId },
    instruction: 'a private clue',
    presentation: { topicMessage: null, thinking: 'hidden' }, options: { steer: false, waitForFinalOutput: true } });
  expect(internal.stableTurnId).toMatch(/^trg_duty_/);
  expect(internal.operatorCorrection).toBeUndefined();
  expect(publish).not.toHaveBeenCalled();
  const history = await open();
  const selected = history.turns[0].id;
  await call({ op: 'publish-answer', turnId: selected, revision: history.revision });
  await call({ op: 'publish-answer', turnId: selected, revision: (await open()).revision });
  expect(publish).toHaveBeenCalledExactlyOnceWith(session.sessionId, 'first private answer', selected, undefined, expect.any(Function));
});

it('rejects public publication when the original group routes replies to a DM', async () => {
  const sessionReply = vi.fn();
  const send = productionFunction('src/core/worker-pool.ts', 'publishDutyReply', {
    findActiveBySessionId: () => ({ session: {} }),
    privateReplyEnabled: () => true,
    requireCallbacks: () => ({ sessionReply }),
    sessionAnchorId: () => 'om_test',
  });
  await expect(send('session', 'answer', 'uuid')).rejects.toThrow('配置为私聊回复');
  expect(sessionReply).not.toHaveBeenCalled();
});

it.each([
  { cliId: 'codex-app' },
  { cliId: 'codex', cliLaunchSnapshot: { state: 'resolved', cliId: 'codex-app' } },
])('uses native queue guidance for the launched Codex App session (%o)', async (agent) => {
  const session = { sessionId: randomUUID(), larkAppId: 'app', chatId: 'oc_group', ...agent } as Session;
  const ds = { session, codexAppInterruptTarget: { generation: 'gen', turnEpoch: 7, replyTurnId: 'om_A',
    guide: { count: 3, tailId: 'om_C' } } };
  live.set(session.sessionId, ds);
  const before = await handlePrivateGuidance(session, { op: 'open' });
  if (!('active' in before)) throw Error('missing live queue');
  expect(before.active?.queued).toBe(3);
  const calls = dispatch.mock.calls.length;
  await handlePrivateGuidance(session, { op: 'guide', target: before.active!.target });
  expect(guide).toHaveBeenLastCalledWith(ds, JSON.stringify(['gen', 7, 'om_C']));
  expect(dispatch.mock.calls).toHaveLength(calls);
});


it.each([
  { cliId: 'claude-code' }, { cliId: 'codex' }, { cliId: 'pi' }, { cliId: 'traex' }, { cliId: 'grok' },
  { cliId: 'codex-app', cliLaunchSnapshot: { state: 'resolved', cliId: 'traex' } },
])('queues the explicit private @steer on the original session (%o)', async agent => {
  const session = { sessionId: randomUUID(), larkAppId: 'app', chatType: 'group', ...agent,
    chatId: 'oc_group', scope: 'chat', cliSessionId: randomUUID() } as Session;
  live.set(session.sessionId, {
    session, larkAppId: 'app', chatId: 'oc_group', scope: 'chat', lastScreenStatus: 'working',
  });
  const opened = await handlePrivateGuidance(session, { op: 'open' });
  if (!('revision' in opened)) throw new Error('missing conversation');
  expect(opened.active).toEqual({ question: '当前会话' });
  await expect(handlePrivateGuidance(session, { op: 'guide', target: 'fake' })).rejects.toThrow('轮次或队列');

  dispatch.mockResolvedValueOnce({ ok: true, output: { content: 'still private' } });
  await handlePrivateGuidance(session, {
    op: 'append', revision: opened.revision, text: 'send the release note', allowPublish: true,
  });
  await vi.waitFor(async () => {
    const view = await handlePrivateGuidance(session, { op: 'open' });
    if (!('turns' in view)) throw new Error('missing conversation');
    expect(view.turns.at(-1)?.answer).toBe('still private');
  });
  const [request, , internal] = dispatch.mock.lastCall!;
  expect(request).toMatchObject({
    actor: 'owner', target: { sessionId: session.sessionId },
    instruction: '@steer\nsend the release note',
    presentation: { topicMessage: null, thinking: 'hidden' },
    options: { steer: false, waitForFinalOutput: true },
  });
  expect(internal.operatorCorrection).toBe(true);
  expect(hasDutyPublishPermission(internal.stableTurnId)).toBe(true);
});

it.each(['append', 'ask'] as const)('uses explicit @steer for %s when a Codex App chat requires serial input', async op => {
  const session = { sessionId: randomUUID(), larkAppId: 'app', chatId: serialChat,
    cliId: 'codex-app', cliSessionId: randomUUID() } as Session;
  live.set(session.sessionId, { session, larkAppId: 'app', codexAppInterruptTarget: {
    generation: 'gen', turnEpoch: 7, replyTurnId: 'om_A', guide: { count: 2, tailId: 'om_B' },
  } });
  const opened = await handlePrivateGuidance(session, { op: 'open' });
  if (!('active' in opened)) throw new Error('missing live session');
  expect(opened.active?.target).toBeUndefined();
  dispatch.mockResolvedValueOnce({ ok: true, output: { content: 'private answer' } });
  await handlePrivateGuidance(session, { op, revision: opened.revision, text: 'serial room clue' });
  await vi.waitFor(() => expect(dispatch.mock.lastCall?.[0]).toMatchObject({
    target: { sessionId: session.sessionId }, instruction: expect.stringMatching(/^@steer\n/),
    options: { steer: false },
  }));
  expect(dispatch.mock.lastCall?.[0].actor).toBe(op === 'append' ? 'owner' : undefined);
  expect(dispatch.mock.lastCall?.[2]).toMatchObject({ operatorCorrection: true });
});


it.each([
  { cliId: 'pi', sandbox: 'scratch' },
  { cliId: 'grok', sandbox: 'scratch' },
  { cliId: 'traex', backendType: 'remote-runner' },
])('rejects a session where the private answer channel is unavailable (%o)', async (mode) => {
  const session = { sessionId: randomUUID(), larkAppId: 'app', chatType: 'group',
    chatId: 'oc_group', ...mode } as Session;
  const calls = dispatch.mock.calls.length;
  await expect(handlePrivateGuidance(session, { op: 'open' })).rejects.toThrow('后台接收本轮答复');
  expect(dispatch.mock.calls).toHaveLength(calls);
});
