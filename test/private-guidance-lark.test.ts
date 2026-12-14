import { randomUUID } from 'node:crypto';
import { expect, it, vi } from 'vitest';
import { hasDutyPublishPermission } from '../src/utils/duty-turn.js';
import type { Session } from '../src/types.js';
import type { DaemonSession } from '../src/core/types.js';
import { writeRoleReplyPrivately } from '../src/core/role-resolver.js';
import * as sessionStore from '../src/services/session-store.js';
import { closeSession, getActiveSessionsRegistry, publishDutyReply, setActiveSessionsRegistry } from '../src/core/worker-pool.js';
import { decideDashboardAuth } from '../src/dashboard/auth.js';
import { handlePrivateGuidance } from '../src/services/private-guidance-lark.js';
import { dutyPublicationUuid } from '../src/services/duty-publication.js';

type GuidanceDependencies = NonNullable<Parameters<typeof handlePrivateGuidance>[3]>;
const serialChat = 'oc_serial';

function fixture(session: Session, runtime: Partial<DaemonSession> = {}) {
  const ds = { session, larkAppId: 'app', worker: null, ...runtime } as DaemonSession;
  const live = new Map([[session.sessionId, ds]]);
  const dispatch = vi.fn<GuidanceDependencies['triggerSessionTurn']>();
  const guide = vi.fn(async () => 'delivered' as const);
  const publish = vi.fn(async () => 'om_receipt');
  const readQuestion = vi.fn(async () => ({
    items: [{ chat_id: session.chatId, msg_type: 'text', body: { content: '{"text":"original question"}' } }],
  }));
  const deps = {
    getBotConfig: () => ({ larkAppId: 'app', larkAppSecret: 'fixture', cliId: 'codex-app' as const,
      workingDir: '/tmp', groupSerialInput: { [serialChat]: true as const } }),
    getStrictOwnerOpenId: (): string | undefined => 'ou_owner',
    ownerResolutionAllowsAnonymous: (): boolean => false,
    resolveVerifiedUserIdentityByUnionId: async () => ({ openId: 'ou_manager', unionId: 'on_manager', type: 'user' as const }),
    resolveDashboardAdminOpenIds: () => ['ou_staff'],
    resolveUserUnionId: async () => ({ unionId: 'on_staff' }),
    getMessageDetail: readQuestion,
    getActiveSessionsRegistry: () => live,
    findActiveBySessionId: (id: string) => live.get(id),
    publishDutyReply: publish, guideCodexAppQueue: guide, triggerSessionTurn: dispatch,
  } satisfies GuidanceDependencies;
  const call = (body: object, operator?: string) => handlePrivateGuidance(session, body, operator, deps);
  const open = async (operator?: string) => {
    const view = await call({ op: 'open' }, operator);
    if (!('revision' in view)) throw new Error('missing conversation');
    return view;
  };
  return { ds, deps, call, open, dispatch, guide, publish, readQuestion };
}

it('keeps internal turns off the group transport and publishes only the selected draft', async () => {
  const session = { sessionId: randomUUID(), chatType: 'group', chatId: 'oc_group', cliId: 'codex-app',
    larkAppId: 'app', rootMessageId: 'om_original', cliSessionId: randomUUID(), cliInstanceBinding: { codexHome: '/fixture' } } as Session;
  const { call, open, dispatch, publish, readQuestion } = fixture(session);
  dispatch.mockResolvedValue({ ok: true, output: { content: JSON.stringify({ answer: 'staff only', draft: 'answer for group' }) } });
  expect(decideDashboardAuth({ method: 'POST', pathname: '/api/sessions/s/private-guidance', hasTokenParam: false,
    presentedToken: undefined, activeToken: 'admin' }).kind).toBe('deny401');
  await expect(open('on_member')).rejects.toThrow('值班人员');
  expect(readQuestion).not.toHaveBeenCalled();
  const opened = await open('on_staff');
  await call({ op: 'ask', text: 'internal clue', revision: opened.revision }, 'on_staff');
  await vi.waitFor(async () => expect((await open('on_staff')).turns[0]?.draft).toBe('answer for group'));
  expect(dispatch).toHaveBeenCalledTimes(1);
  expect(publish).not.toHaveBeenCalled();
  const same = await open('on_staff');
  expect(dispatch.mock.calls[0][0]).toMatchObject({ target: { sessionId: session.sessionId }, options: { steer: true, waitForFinalOutput: true } });
  expect(same.turns[0].input).toBe('internal clue');
  await call({ op: 'publish', revision: same.revision }, 'on_staff');
  expect(publish.mock.calls).toEqual([[session.sessionId, 'answer for group', expect.stringMatching(/^duty_/), undefined, expect.any(Function)]]);
});

it('preserves existing guidance records when a co-manager opens or appends to private history', async () => {
  const session = { sessionId: randomUUID(), chatType: 'group', chatId: 'oc_group', cliId: 'codex-app',
    larkAppId: 'app', cliSessionId: randomUUID() } as Session;
  const { call, open, dispatch, publish } = fixture(session);
  dispatch.mockResolvedValue({ ok: true, output: { content: '{"answer":"staff only","draft":"unpublished draft"}' } });
  await call({ op: 'ask', text: 'legacy correction', revision: (await open()).revision });
  await vi.waitFor(async () => expect((await open()).turns[0]?.draft).toBe('unpublished draft'));
  const coManager = { unionId: 'on_manager' };
  const opened = await call({ op: 'open', coManager });
  if (!('revision' in opened)) throw new Error('missing conversation');
  expect(opened.canAgentPublish).toBe(false);
  expect(opened.turns).toMatchObject([{ input: 'legacy correction', draft: 'unpublished draft' }]);
  dispatch.mockResolvedValue({ ok: true, output: { content: 'private answer' } });
  const appended = await call({ op: 'append', text: 'private question', revision: opened.revision, coManager });
  if (!('revision' in appended)) throw new Error('missing conversation');
  expect(appended.turns.map(turn => turn.input)).toEqual(['legacy correction', 'private question']);
  await vi.waitFor(async () => {
    const current = await call({ op: 'open', coManager });
    if (!('revision' in current)) throw new Error('missing conversation');
    expect(current.turns.map(turn => turn.answer)).toEqual(['staff only', 'private answer']);
  });
  expect((await open()).turns.map(turn => turn.draft)).toEqual(['unpublished draft', '']);
  const [request, , options] = dispatch.mock.lastCall!;
  expect(request.actor).toBeUndefined();
  expect(options?.dashboardOperator).toEqual({ sender: { openId: 'ou_manager', unionId: 'on_manager', type: 'user' } });
  expect(publish).not.toHaveBeenCalled();
});

it('returns history replies to the operator and publishes exactly the earlier answer selected', async () => {
  const session = { sessionId: randomUUID(), chatType: 'group', chatId: 'oc_group', cliId: 'codex-app',
    larkAppId: 'app', cliSessionId: randomUUID() } as Session;
  const { call, open, dispatch, publish } = fixture(session);
  for (const answer of ['first private answer', 'second private answer']) {
    dispatch.mockResolvedValueOnce({ ok: true, output: { content: answer } });
    await call({ op: 'append', text: 'a private clue', revision: (await open()).revision });
    await vi.waitFor(async () => expect((await open()).turns.at(-1)?.answer).toBe(answer));
  }
  const [request, , internal] = dispatch.mock.lastCall!;
  expect(request).toMatchObject({ actor: 'owner', target: { sessionId: session.sessionId },
    instruction: 'a private clue',
    presentation: { topicMessage: null, thinking: 'hidden' }, options: { steer: false, waitForFinalOutput: true } });
  expect(internal?.stableTurnId).toMatch(/^trg_duty_/);
  expect(internal?.operatorCorrection).toBeUndefined();
  expect(publish).not.toHaveBeenCalled();
  const history = await open();
  const selected = history.turns[0].id;
  await call({ op: 'publish-answer', turnId: selected, revision: history.revision });
  await call({ op: 'publish-answer', turnId: selected, revision: (await open()).revision });
  expect(publish.mock.calls).toEqual([[session.sessionId, 'first private answer', expect.stringMatching(/^duty_/), undefined, expect.any(Function)]]);
});

it('keeps an accepted history turn running until its final arrives', async () => {
  const session = { sessionId: randomUUID(), chatType: 'group', chatId: 'oc_group', cliId: 'codex-app',
    larkAppId: 'app', cliSessionId: randomUUID() } as Session;
  const { call, open, dispatch, publish } = fixture(session);
  dispatch.mockResolvedValue({ ok: true, action: 'queued' });
  await call({ op: 'append', text: 'long private task', revision: (await open()).revision });
  await vi.waitFor(async () => expect((await open()).turns[0]?.state).toBe('running'));
  const running = await open();
  expect(running.busy).toBe(true);
  expect(dispatch.mock.calls[0]![0].options).not.toHaveProperty('timeoutMs');
  const internal = dispatch.mock.calls[0]![2];
  internal?.onLateFinalOutput?.('answer after the caller stopped waiting');
  const answered = await open();
  expect(answered.busy).toBe(false);
  expect(answered.turns[0]).toMatchObject({ answer: 'answer after the caller stopped waiting', answeredAt: expect.any(Number) });
  await call({ op: 'publish-answer', turnId: answered.turns[0]!.id, revision: answered.revision });
  expect(publish).toHaveBeenCalledOnce();
});

it('settles a running private turn when the operator closes the session', async () => {
  const previous = getActiveSessionsRegistry();
  vi.useFakeTimers();
  sessionStore.init('app');
  try {
    const session = sessionStore.createSession('oc_group', 'om_original', 'example', 'group', 'thread');
    Object.assign(session, { larkAppId: 'app', cliId: 'codex-app', cliSessionId: randomUUID() });
    sessionStore.updateSession(session);
    const { ds, call, open, dispatch } = fixture(session, { scope: 'thread', chatId: session.chatId });
    setActiveSessionsRegistry(new Map([[session.rootMessageId, ds]]));
    dispatch.mockResolvedValue({ ok: true, action: 'queued' });
    await call({ op: 'append', text: 'private task', revision: (await open()).revision });
    await vi.advanceTimersByTimeAsync(0);
    const turn = (await open()).turns[0]!;
    expect(turn.state).toBe('running');
    const sink = dispatch.mock.calls[0]![2]!;
    ds.pendingWaitPromises = new Map([[turn.dispatchTurnId!, {
      started: true, resolve: sink.onLateFinalOutput!, reject: sink.onLateFailure!,
    }]]);

    await closeSession(session.sessionId, { explicitClose: true, userClosed: true, awaitWorkerExit: false });
    await vi.advanceTimersByTimeAsync(3_600_000);
    expect(sessionStore.getSessionFresh(session.sessionId)?.status).toBe('closed');
    expect((await open()).turns[0]).toMatchObject({ state: 'failed', answeredAt: expect.any(Number) });
    expect(ds.pendingWaitPromises?.has(turn.dispatchTurnId!)).toBe(false);
  } finally {
    setActiveSessionsRegistry(previous);
    sessionStore.init('app', { owner: false });
    vi.useRealTimers();
  }
});

it.each(['accepted-first', 'final-first'] as const)('preserves the frozen target across %s settlement for cross-channel dedup', async order => {
  const session = { sessionId: randomUUID(), chatType: 'group', chatId: 'oc_group', cliId: 'codex-app',
    larkAppId: 'app', cliSessionId: randomUUID(), scope: 'chat', dutyPrivateTranscript: true } as Session;
  const { call, open, dispatch, publish } = fixture(session, { scope: 'chat', chatId: 'oc_group' });
  let settle!: (result: object) => void;
  let internal: typeof dispatch.mock.calls[0][2];
  dispatch.mockImplementation((_request, _context, options) => {
    internal = options;
    return new Promise(resolve => { settle = resolve; });
  });
  await call({ op: 'append', text: 'publish after answering', revision: (await open()).revision, allowPublish: true });
  await vi.waitFor(() => expect(dispatch).toHaveBeenCalledOnce());
  await vi.waitFor(() => expect(settle).toBeDefined());
  internal?.validateBeforeDispatch?.();
  const pending = await open();
  expect(pending.turns[0]?.target).toEqual({ mode: 'plain', chatId: 'oc_group' });
  const turn = pending.turns[0]!;
  const accepted = () => settle({ ok: true, triggerId: turn.dispatchTurnId, action: 'queued' });
  const final = () => internal?.onLateFinalOutput?.('public answer');
  if (order === 'accepted-first') { accepted(); await vi.waitFor(async () => expect((await open()).turns[0]?.state).toBe('running')); final(); }
  else { final(); accepted(); }
  await vi.waitFor(async () => expect((await open()).turns[0]?.answer).toBe('public answer'));
  const answered = await open();
  expect(answered.turns[0]?.target).toEqual({ mode: 'plain', chatId: 'oc_group' });
  await call({ op: 'publish-answer', turnId: turn.id, revision: answered.revision });
  const expected = dutyPublicationUuid('app', session.sessionId, turn.dispatchTurnId!, { mode: 'plain', chatId: 'oc_group' }, 'public answer');
  expect(publish.mock.calls[0]![2]).toBe(expected);
});

it('rejects public publication when the original group routes replies to a DM', async () => {
  const chatId = 'oc_' + randomUUID();
  const session = { sessionId: randomUUID(), larkAppId: 'app', chatId,
    chatType: 'group', scope: 'thread', rootMessageId: 'om_original' } as Session;
  const { ds } = fixture(session);
  const previous = getActiveSessionsRegistry();
  writeRoleReplyPrivately('app', chatId, true);
  setActiveSessionsRegistry(new Map([[session.rootMessageId, ds]]));
  try {
    await expect(publishDutyReply(session.sessionId, 'answer', randomUUID())).rejects.toThrow('配置为私聊回复');
  } finally {
    setActiveSessionsRegistry(previous);
  }
});

it.each([
  { cliId: 'codex-app' },
  { cliId: 'codex', cliLaunchSnapshot: { state: 'resolved', cliId: 'codex-app' } },
])('uses native queue guidance for the launched Codex App session (%o)', async (agent) => {
  const session = { sessionId: randomUUID(), larkAppId: 'app', chatId: 'oc_group', ...agent } as Session;
  const { ds, open, call, guide, dispatch } = fixture(session, {
    codexAppInterruptTarget: { generation: 'gen', turnEpoch: 7, replyTurnId: 'om_A', guide: { count: 3, tailId: 'om_C' } },
  });
  const before = await open();
  expect(before.active?.queued).toBe(3);
  expect(before.active?.replyDestination).toBe('feishu');
  await call({ op: 'guide', target: before.active!.target });
  expect(guide).toHaveBeenLastCalledWith(ds, JSON.stringify(['gen', 7, 'om_C']));
  expect(dispatch).not.toHaveBeenCalled();
});


it.each([
  { cliId: 'claude-code' }, { cliId: 'codex' }, { cliId: 'pi' }, { cliId: 'traex' }, { cliId: 'grok' },
  { cliId: 'codex-app', cliLaunchSnapshot: { state: 'resolved', cliId: 'traex' } },
])('queues the explicit private @steer on the original session (%o)', async agent => {
  const session = { sessionId: randomUUID(), larkAppId: 'app', chatType: 'group', ...agent,
    chatId: 'oc_group', scope: 'chat', cliSessionId: randomUUID() } as Session;
  const { call, open, dispatch } = fixture(session, { chatId: 'oc_group', scope: 'chat', lastScreenStatus: 'working' });
  const opened = await open();
  expect(opened.active).toEqual({ question: '当前会话' });
  await expect(call({ op: 'guide', target: 'fake' })).rejects.toThrow('轮次或队列');

  dispatch.mockResolvedValueOnce({ ok: true, output: { content: 'still private' } });
  await call({ op: 'append', revision: opened.revision, text: 'send the release note', allowPublish: true });
  await vi.waitFor(async () => expect((await open()).turns.at(-1)?.answer).toBe('still private'));
  const [request, , internal] = dispatch.mock.lastCall!;
  expect(request).toMatchObject({
    actor: 'owner', target: { sessionId: session.sessionId },
    instruction: '@steer\nsend the release note',
    presentation: { topicMessage: null, thinking: 'hidden' },
    options: { steer: false, waitForFinalOutput: true },
  });
  expect(internal?.operatorCorrection).toBe(true);
  expect(internal?.stableTurnId).toMatch(/^trg_duty_history_publish_[0-9a-f-]{36}$/);
  expect(hasDutyPublishPermission(internal?.stableTurnId, Number.MAX_SAFE_INTEGER)).toBe(true);
});

it.each(['append', 'ask'] as const)('uses explicit @steer for %s when a Codex App chat requires serial input', async op => {
  const session = { sessionId: randomUUID(), larkAppId: 'app', chatId: serialChat,
    cliId: 'codex-app', cliSessionId: randomUUID() } as Session;
  const { call, open, dispatch } = fixture(session, { codexAppInterruptTarget: {
    generation: 'gen', turnEpoch: 7, replyTurnId: 'om_A', guide: { count: 2, tailId: 'om_B' },
  } });
  const opened = await open();
  expect(opened.active?.target).toBeUndefined();
  dispatch.mockResolvedValueOnce({ ok: true, output: { content: 'private answer' } });
  await call({ op, revision: opened.revision, text: 'serial room clue' });
  await vi.waitFor(async () => expect((await open()).turns.at(-1)?.answer).toBe('private answer'));
  expect(dispatch.mock.lastCall?.[0]).toMatchObject({
    target: { sessionId: session.sessionId }, instruction: expect.stringMatching(/^@steer\n/),
    options: { steer: false },
  });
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
  const { open, dispatch } = fixture(session);
  await expect(open()).rejects.toThrow('后台接收本轮答复');
  expect(dispatch).not.toHaveBeenCalled();
});

it.each(['co-manager', 'no bot owner'])('delivers a private reply for %s without assuming a personal owner identity', async role => {
  const session = { sessionId: randomUUID(), chatType: 'group', chatId: 'oc_group', cliId: 'codex-app',
    larkAppId: 'app', cliSessionId: randomUUID() } as Session;
  const { call, open, dispatch, deps } = fixture(session);
  if (role === 'no bot owner') {
    // Genuinely ownerless/multi-user configuration: every candidate resolves.
    deps.getStrictOwnerOpenId = () => undefined;
    deps.ownerResolutionAllowsAnonymous = () => true;
  }
  dispatch.mockResolvedValue({ ok: true, output: { content: 'private answer' } });
  await call({ op: 'append', text: 'private question', revision: (await open()).revision,
    ...(role === 'co-manager' ? { coManager: { unionId: 'on_staff' } } : {}) });
  await vi.waitFor(async () => expect((await open()).turns[0]?.answer).toBe('private answer'));
  const [request, , options] = dispatch.mock.calls[0]!;
  expect(request.actor).toBeUndefined();
  expect(options?.dashboardOperator).toBeDefined();
  if (role === 'no bot owner') expect(options?.dashboardOperator).toMatchObject({ anonymous: true, sender: undefined });
});

it('fails closed before dispatch when a co-manager union cannot be resolved', async () => {
  const session = { sessionId: randomUUID(), chatType: 'group', chatId: 'oc_group', cliId: 'codex-app',
    larkAppId: 'app', cliSessionId: randomUUID() } as Session;
  const { call, open, dispatch, deps } = fixture(session);
  deps.resolveVerifiedUserIdentityByUnionId = async () => undefined;
  const revision = (await open()).revision;
  await expect(call({ op: 'append', text: 'q', revision, coManager: { unionId: 'on_ghost' } }))
    .rejects.toThrow('无法验证协管者身份');
  expect(dispatch).not.toHaveBeenCalled();
});

it.each([
  ['an explicitly declared owner that is unresolved', () => false],
  ['an unresolved email/union allowlist candidate', () => false],
])('keeps the owner-actor fail-closed path when %s', async (_case, allowsAnonymous) => {
  const session = { sessionId: randomUUID(), chatType: 'group', chatId: 'oc_group', cliId: 'codex-app',
    larkAppId: 'app', cliSessionId: randomUUID() } as Session;
  const { call, open, dispatch, deps } = fixture(session);
  deps.getStrictOwnerOpenId = () => undefined;
  deps.ownerResolutionAllowsAnonymous = allowsAnonymous;
  dispatch.mockResolvedValue({ ok: false, errorCode: 'owner_unresolved', error: 'owner_unresolved' });
  await call({ op: 'append', text: 'q', revision: (await open()).revision });
  // The service still routes through actor:'owner'; trigger-session owns the
  // owner_unresolved rejection (covered by trigger-session-root-message).
  await vi.waitFor(() => expect(dispatch).toHaveBeenCalled());
  const [request, , options] = dispatch.mock.calls[0]!;
  expect(request.actor).toBe('owner');
  expect(options?.dashboardOperator).toBeUndefined();
});

it('allows the anonymous path only when the registry classifier says the ownerless/multi-user set is clean', async () => {
  const session = { sessionId: randomUUID(), chatType: 'group', chatId: 'oc_group', cliId: 'codex-app',
    larkAppId: 'app', cliSessionId: randomUUID() } as Session;
  const { call, open, dispatch, deps } = fixture(session);
  deps.getStrictOwnerOpenId = () => undefined;
  deps.ownerResolutionAllowsAnonymous = () => true;
  dispatch.mockResolvedValue({ ok: true, output: { content: 'ok' } });
  await call({ op: 'append', text: 'q', revision: (await open()).revision });
  await vi.waitFor(() => expect(dispatch).toHaveBeenCalled());
  const [request, , options] = dispatch.mock.calls[0]!;
  expect(request.actor).toBeUndefined();
  expect(options?.dashboardOperator).toMatchObject({ anonymous: true });
});
