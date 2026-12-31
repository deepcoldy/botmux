import { isCodexAppCliId } from '../src/adapters/cli/types.js';
import * as client from '../src/im/lark/client.js';
import { larkApiError } from '../src/im/lark/lark-errors.js';
import { loadDaemonFunction } from './helpers/daemon-function-harness.js';
import { expect, it, vi } from 'vitest';
import { publicConversation } from '../src/im/lark/public-conversation.js';
import { buildNewTopicCliInput, buildFollowUpCliInput } from '../src/core/session-manager.js';
import { buildTurnReplyCard } from '../src/im/lark/turn-reply-card.js';
import { buildCanonicalFinalReplyCard } from '../src/im/lark/md-card.js';

const turn = { app: 'cli_app', chat: 'oc_chat', id: 'om_now', time: 60, thread: 'omt_here', root: 'om_root', parent: 'om_parent' };
function row(name: string, time: number, extra = {}) {
  return { chat_id: turn.chat, message_id: 'om_' + name, create_time: String(time),
    sender: { sender_type: 'user', sender_name: 'A' }, msg_type: 'text',
    body: { content: JSON.stringify({ text: name }) }, ...extra };
}
const root = row('root', 30, { thread_id: turn.thread, msg_type: 'image', body: { content: '{"image_key":"img_root"}' } });
const parent = row('parent', 50, { thread_id: turn.thread, root_id: turn.root,
  msg_type: 'post', body: { content: JSON.stringify({ title: '', content: [[
    { tag: 'text', text: 'Traceback' + 'x'.repeat(5200) + 'ConnectError' }, { tag: 'img', image_key: 'img_post' },
  ]] }) } });
function fixtures(senderType = 'app') {
  const answer = buildTurnReplyCard({
    larkAppId: turn.app, sessionId: 's', turnId: 't', mode: 'unified',
    chatId: turn.chat, rootId: turn.root, version: 1, phase: 'working', createdAtMs: 1,
    progress: ['private-progress'], tools: [{ id: 't', name: 'Read', result: 'private-result' }],
    finalCard: buildCanonicalFinalReplyCard({ markdown: 'visible-answer' }),
  }, { showProcess: true, showToolResults: true, canStop: true, showLiveUsage: true });
  const bot = row('bot', 34, { thread_id: turn.thread, sender: { sender_type: senderType, id: turn.app },
    msg_type: 'interactive', body: { content: answer } });
  return {
    detail: vi.fn(async (id: string) => [root, parent, bot].find(m => m.message_id === id)),
    group: vi.fn(async (_before: number) => [row('background', 15), row('other-topic', 16, { thread_id: 'omt_else' }),
      row('group-private', 17, { is_private: true }),
      row('deleted', 18, { deleted: true }), row('late', 31)]),
    thread: vi.fn(async () => [root, bot, row('owner-reply', 37, { thread_id: turn.thread }), parent,
      ...[{ is_recalled: true }, { visible_to: ['ou_one'] }, { is_private: true },
        { visible_to_user_id: 'ou_one' }, { is_ephemeral: true }, { recalled: true },
        { chat_id: 'oc_other' },
        { root_id: 'om_another' }, { sender: { sender_type: 'app', id: 'other' } },
        { message_id: turn.id }, { create_time: '70' }].map((extra, i) =>
        row('private-' + i, 54, { thread_id: turn.thread, ...extra }))]),
    image: vi.fn(async (_id: string, key: string) => ({ type: 'image' as const, path: '/' + key, name: key })),
  };
}

it('joins pre-topic, root, direct quote, public answer and images for both Codex entry points', async () => {
  const api = fixtures();
  const memory = await publicConversation(turn, async () => true, () => api);
  expect(api.group).toHaveBeenCalledWith(30);
  expect(api.image.mock.calls).toEqual([['om_parent', 'img_post'], ['om_root', 'img_root']]);
  const opening = buildNewTopicCliInput('question', 's', 'codex-app', undefined, memory.images,
    undefined, undefined, undefined, undefined, 'zh', undefined, { codexAppMessageContext: memory.body });
  const follow = buildFollowUpCliInput('follow-up', 's2', {
    cliId: 'codex-app', attachments: memory.images, codexAppMessageContext: memory.body,
    substituteTrigger: { target: { openId: 'ou_owner' }, personalSubstitute: true, customPrompt: 'owner-only' },
  });
  for (const payload of [opening, follow]) {
    const ctx = payload.codexAppInput!;
    expect(ctx.localImages?.map(i => i.path)).toEqual(['/img_post', '/img_root']);
    const chunks = Object.entries(ctx.additionalContext!).filter(([key]) => key.startsWith('botmux_message_context'));
    expect(chunks.every(([, c]) => c.kind === 'untrusted')).toBe(true);
    const text = chunks.map(([, c]) => c.value).join('');
    expect(text).toMatch(/background.*visible-answer.*owner-reply.*Traceback.*ConnectError/s);
    expect(text.match(/ConnectError/g)).toHaveLength(1);
    expect(text).not.toMatch(/private-|group-private|late|deleted|other-topic|owner-only/);
  }
  expect(JSON.stringify(opening)).not.toContain('owner-only');
});

it('keeps group and topic windows independent and falls back on missing images', async () => {
  const api = fixtures();
  api.image.mockRejectedValue(new Error('unavailable'));
  const topic = await publicConversation(turn, async () => true, () => api);
  expect(topic.body).toContain('ConnectError');
  expect(topic.images).toEqual([]);
  const group = await publicConversation({ ...turn, root: undefined, thread: undefined, parent: undefined },
    async () => true, () => api);
  expect(api.group).toHaveBeenLastCalledWith(60);
  expect(group.body).toContain('late');
  expect(group.body).not.toMatch(/owner-reply|other-topic|Traceback/);
  expect(api.thread).toHaveBeenCalledOnce();
});

it('does not read on denial and drops the whole result if access changes', async () => {
  const api = fixtures();
  const allowed = vi.fn(async () => false);
  await publicConversation(turn, allowed, () => api);
  expect(api.thread).not.toHaveBeenCalled();
  expect(api.detail).not.toHaveBeenCalled();
  allowed.mockResolvedValueOnce(true);
  expect(await publicConversation(turn, allowed, () => api)).toEqual({ body: '', images: [] });
  expect(api.image).toHaveBeenCalled();
});

it('uses verified root metadata when routing recovered the current topic', async () => {
  const api = fixtures();
  const memory = await publicConversation({ ...turn, thread: undefined, recoveredRoot: turn.root }, async () => true, () => api);
  expect(api.thread).toHaveBeenCalledWith(turn.thread);
  expect(memory.body).toContain('visible-answer');
  expect(memory.body).not.toContain('late');
});

it.each([true, false])('keeps main history without expanding a quoted topic (readable=%s)', async readable => {
  const api = fixtures();
  if (!readable) api.detail.mockResolvedValue(undefined);
  const memory = await publicConversation({ ...turn, thread: undefined, parent: turn.root }, async () => true, () => api);
  expect(api.thread).not.toHaveBeenCalled();
  expect(api.group).toHaveBeenCalledWith(turn.time);
  expect(memory.body).toContain('late');
  expect(memory.body).not.toContain('owner-reply');
});

it('scans past unrelated traffic and stops at the eligible count in each window', async () => {
  const detail = vi.spyOn(client, 'getMessageDetail').mockResolvedValue({
    items: [row('root', 30, { thread_id: turn.thread })],
  } as Awaited<ReturnType<typeof client.getMessageDetail>>);
  const counts: number[] = [];
  const scan = vi.spyOn(client, 'listChatMessagesUntil').mockImplementation(async (_, __, options) => {
    const thread = options?.threadId;
    const rows = [];
    for (let i = 0; i < 100; i++) {
      const item = i < 55
        ? row('noise' + i, 10, thread ? { thread_id: thread, sender: { sender_type: 'bot', id: 'other' } }
          : { thread_id: 'omt_other' })
        : row((thread ? 'reply' : 'main') + i, thread ? 40 : 10, { thread_id: thread });
      rows.push(item);
      if (options?.stopAfter?.(item, rows.length)) break;
    }
    counts.push(rows.length);
    return rows.reverse();
  });
  try {
    const result = await publicConversation({ ...turn, parent: undefined }, async () => true);
    expect(result.body).toContain('reply55');
    expect(result.body).toContain('main55');
    expect(counts).toEqual([85, 75]);
  } finally {
    scan.mockRestore();
    detail.mockRestore();
  }
});

it('does not substitute unrelated current group traffic for a withdrawn topic root', async () => {
  const api = fixtures();
  api.detail.mockResolvedValueOnce(undefined);
  api.thread.mockResolvedValue([parent]);
  const memory = await publicConversation(turn, async () => true, () => api);
  expect(api.group).not.toHaveBeenCalled();
  expect(memory.body).toContain('ConnectError');
});


it('only admits opted-in internal platform turns and honors the group read policy', async () => {
  const api = fixtures();
  const config = { codexAppPublicConversation: true };
  const scope = {
    isCodexAppCliId,
    getBot: () => ({ config }),
    normalizeBrand: () => 'feishu',
    groupContextReadPolicy: vi.fn(() => 'normal'),
    getChatRoutingFacts: vi.fn(async () => ({ mode: 'group', external: false })),
    resolveEffectiveSubstituteMode: () => ({ personalSubstitute: { transport: 'platform' } }),
    publicConversation: (t: Parameters<typeof publicConversation>[0], allowed: () => Promise<boolean>) =>
      publicConversation(t, allowed, () => api),
  };
  const run = loadDaemonFunction('readPublicConversation', scope);
  const event = { sender: { sender_type: 'user' }, message: {
    chat_id: turn.chat, message_id: turn.id, create_time: '60', thread_id: turn.thread, root_id: turn.root,
  } };
  const ctx = { larkAppId: turn.app, chatId: turn.chat, chatType: 'group', messageId: turn.id };
  const personal = { ...ctx, substituteTrigger: { personalSubstitute: true } };
  await run(event, { ...ctx, dormantRawPassthroughReentry: { commandContent: '/model' } }, 'codex-app');
  await run(event, ctx, 'claude-code');
  await run(event, { ...personal, personalBridgeInbound: true }, 'codex-app');
  await run(event, { ...ctx, chatType: 'p2p' }, 'codex-app');
  scope.groupContextReadPolicy.mockReturnValueOnce('strict');
  await run(event, ctx, 'codex-app');
  expect(scope.getChatRoutingFacts).not.toHaveBeenCalled();
  scope.getChatRoutingFacts.mockResolvedValueOnce({ mode: 'group', external: true });
  await run(event, personal, 'codex-app');
  expect(api.thread).not.toHaveBeenCalled();
  config.codexAppPublicConversation = false;
  expect((await run(event, ctx, "codex-app")).body).toBe('');
  config.codexAppPublicConversation = true;
  const direct = await run(event, ctx, 'codex-app');
  expect(direct.body).toContain('visible-answer');
  expect(await run(event, personal, 'codex-app')).toEqual(direct);
});

it.each(['image', 'group', 'revoked'] as const)('preserves topic text on slow optional reads but rechecks access (%s)', async kind => {
  vi.useFakeTimers();
  try {
    const api = fixtures();
    api[kind === 'group' ? 'group' : 'image'].mockImplementation(() => new Promise<never>(() => {}));
    const allowed = vi.fn(async () => kind !== 'revoked').mockResolvedValueOnce(true);
    const result = publicConversation(turn, allowed, () => api);
    await vi.advanceTimersByTimeAsync(8000);
    const memory = await result;
    if (kind === 'revoked') expect(memory).toEqual({ body: '', images: [] });
    else expect(memory.body).toContain('ConnectError');
    expect(allowed).toHaveBeenCalledTimes(2);
  } finally { vi.useRealTimers(); }
});

it('retries a transient failure in the same topic', async () => {
  const api = fixtures();
  api.thread.mockRejectedValueOnce(new Error('timeout'));
  const memory = await publicConversation(turn, async () => true, () => api);
  expect(api.thread.mock.calls).toEqual([[turn.thread], [turn.thread]]);
  expect(memory.body).toContain('visible-answer');
});

it('excludes private roots and recalled quotes even when the topic lists their text and images', async () => {
  const api = fixtures();
  api.detail.mockResolvedValueOnce({ ...root, is_private: true })
    .mockResolvedValueOnce({ ...parent, is_recalled: true });
  const memory = await publicConversation(turn, async () => true, () => api);
  expect(memory.body).toContain('owner-reply');
  expect(memory.body).not.toContain('Traceback');
  expect(api.image).not.toHaveBeenCalled();
  expect(api.group).not.toHaveBeenCalled();
});

it('uses main timeline quotes but excludes topic replies and rejected direct quotes', async () => {
  const api = fixtures();
  api.detail.mockResolvedValueOnce({ ...parent, chat_id: 'other' });
  const quote = { root_id: 'om_first', parent_id: 'om_first' };
  api.group.mockResolvedValue([row('ordinary', 20, quote), row('topic-only', 21, { ...quote, thread_id: 'omt_else' }),
    row('parent', 22)]);
  const memory = await publicConversation({ ...turn, root: undefined, thread: undefined }, async () => true, () => api);
  expect(memory.body).toContain('ordinary');
  expect(memory.body).not.toMatch(/topic-only|parent/);
});

it('still uses topic copies on transport failure', async () => {
  const api = fixtures();
  api.detail.mockRejectedValue(new Error('offline'));
  const memory = await publicConversation(turn, async () => true, () => api);
  expect(memory.body).toContain('ConnectError');
  expect(memory.images.map(i => i.name)).toContain('img_root');
});

it.each([230011, 230050, 230110])('respects provider denial %i in both history windows', async code => {
  const api = fixtures();
  api.detail.mockRejectedValue(larkApiError('get message', { code }));
  const topic = await publicConversation(turn, async () => true, () => api);
  expect(topic.body).not.toContain('Traceback');
  expect(api.image).not.toHaveBeenCalled();
  api.group.mockResolvedValue([row('parent', 20, { parent_id: 'om_old' }), row('ordinary', 21)]);
  const group = await publicConversation({ ...turn, root: undefined, thread: undefined }, async () => true, () => api);
  expect(group.body).toContain('ordinary');
  expect(group.body).not.toContain('parent');
});

it('keeps discussion between a main timeline quote and the current question', async () => {
  const api = fixtures();
  api.detail.mockResolvedValue(row('root', 20));
  const memory = await publicConversation({ ...turn, thread: undefined, parent: turn.root }, async () => true, () => api);
  expect(api.group).toHaveBeenCalledWith(turn.time);
  expect(memory.body).toContain('"text":"root"');
  expect(memory.body).toContain('late');
  expect(api.thread).not.toHaveBeenCalled();
});

it('includes bot replies by app or open ID but excludes other bots', async () => {
  const api = fixtures('bot');
  api.group.mockResolvedValue([
    row('own-text', 10, { sender: { sender_type: 'bot', id: 'ou_self' } }),
    row('foreign-text', 11, { sender: { sender_type: 'bot', id: 'ou_other' } }),
  ]);
  const memory = await publicConversation({ ...turn, bot: 'ou_self' }, async () => true, () => api);
  expect(memory.body).toContain('visible-answer');
  expect(memory.body).toContain('own-text');
  expect(memory.body).not.toMatch(/foreign-text|private-progress|private-result/);
});

it('attaches public images and post illustrations only from the target bot or users', async () => {
  const api = fixtures();
  const sender = { sender_type: 'app', id: turn.app };
  api.detail.mockResolvedValueOnce({ ...root, sender }).mockResolvedValueOnce({ ...parent, sender });
  api.group.mockResolvedValue([{ ...root, message_id: 'om_foreign', create_time: '10',
    thread_id: undefined, sender: { sender_type: 'bot', id: 'ou_other' } }]);
  const memory = await publicConversation(turn, async () => true, () => api);
  expect(api.image.mock.calls).toEqual([['om_parent', 'img_post'], ['om_root', 'img_root']]);
  expect(memory.images.map(i => i.name)).toEqual(['img_post', 'img_root']);
});
