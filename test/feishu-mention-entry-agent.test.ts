import { describe, expect, it } from 'vitest';
import { feishuMentionLaunchSnapshot } from '../src/im/lark/mention-entry-agent.js';
import { sessionCliPathOverride } from '../src/core/cli-selection-snapshot.js';
import { EntryAgentConfigError } from '../src/core/entry-agent.js';
import { resolveSessionLaunchModel, resolveSessionModelPinView } from '../src/core/session-model.js';
import { applyTopicModelSpec } from '../src/core/topic-spec.js';
import type { Session } from '../src/types.js';
import type { RoutingContext } from '../src/im/lark/event-dispatcher.js';

const ctx: RoutingContext = { chatId: 'oc_group', chatType: 'group', scope: 'thread', anchor: 'om_root', messageId: 'om_msg', larkAppId: 'cli_test' };
const bot = { config: { feishuMentionAgent: { kind: 'cli', selectionKey: 'traex' } as const }, botOpenId: 'ou_bot' };
const sender = { sender_type: 'user', sender_id: { open_id: 'ou_person' } };
const event = { sender, message: { mentions: [{ id: { open_id: bot.botOpenId } }] } };

describe('Feishu explicit human mention entry Agent', () => {
  it('honors a topic-header model and effort for the CLI selected by the mention', () => {
    const config = { cliId: 'claude-code', feishuMentionAgent: { kind: 'cli', selectionKey: 'codex' } } as const;
    const launch = feishuMentionLaunchSnapshot(ctx, event, false, { config, botOpenId: bot.botOpenId })!;
    const session: Pick<Session, 'cliId' | 'cliLaunchSnapshot' | 'modelPin'> = { cliId: launch.cliId, cliLaunchSnapshot: launch };
    applyTopicModelSpec(session, { ok: true, model: 'gpt-5.6-terra', reasoningEffort: 'xhigh' }, 'ou_person', new Date(0).toISOString());
    expect(resolveSessionLaunchModel({ session }, config)).toBe('gpt-5.6-terra');
    expect(resolveSessionModelPinView({ session }, config)).toMatchObject({
      active: true, launchModel: 'gpt-5.6-terra', launchEffort: 'xhigh',
    });
  });

  it.each(['chat', 'thread'] as const)('selects the requested CLI when a human starts a %s-scope group session', scope => {
    const launch = feishuMentionLaunchSnapshot({ ...ctx, scope }, event, false, bot)!;
    expect(launch).toMatchObject({ state: 'pending', cliId: 'traex' });
    expect(sessionCliPathOverride({ cliLaunchSnapshot: launch }, { cliId: 'codex', cliPathOverride: '/my/codex' })).toBeUndefined();
  });
  it('uses the same inline post mention identity as Feishu routing', () => {
    const message = { content: JSON.stringify({ content: [[{ tag: 'at', user_id: bot.botOpenId }]] }) };
    expect(feishuMentionLaunchSnapshot(ctx, { sender, message }, false, bot)?.cliId).toBe('traex');
  });
  it('routes a human mention using the current group and inherits for unconfigured groups', () => {
    const groupAgent = { kind: 'cli' as const, selectionKey: 'codex' };
    const groups = [{ chatId: ctx.chatId, candidates: [{ agent: groupAgent, weight: 2 }] }];
    const config = { feishuMentionAgent: { kind: 'weighted' as const, candidates: [], groups } };
    expect(feishuMentionLaunchSnapshot(ctx, event, false, { ...bot, config })).toMatchObject({
      cliId: 'codex', entryAgent: groupAgent,
    });
    expect(feishuMentionLaunchSnapshot({ ...ctx, chatId: 'oc_other' }, event, false, { ...bot, config })).toBeUndefined();
  });
  it('accepts a coalesced mention only from the same human sender', () => {
    const followup = { sender, message: {} };
    expect(feishuMentionLaunchSnapshot({ ...ctx, forwardSeedData: event }, followup, false, bot)?.cliId).toBe('traex');
    expect(feishuMentionLaunchSnapshot({ ...ctx, forwardSeedData: event }, { ...followup, sender: { ...sender, sender_id: {open_id: 'ou_other'} } }, false, bot)).toBeUndefined();
  });
  it('leaves ambient questions, other mentions, direct chats and bot senders on their existing route', () => {
    expect(feishuMentionLaunchSnapshot(ctx, { sender, message: { mentions: [{ id: { open_id: 'ou_other' } }] } }, false, bot)).toBeUndefined();
    expect(feishuMentionLaunchSnapshot({ ...ctx, chatType: 'p2p' }, event, false, bot)).toBeUndefined();
    expect(feishuMentionLaunchSnapshot(ctx, { ...event, sender: { sender_type: 'app' } }, false, bot)).toBeUndefined();
    expect(feishuMentionLaunchSnapshot(ctx, event, true, bot)).toBeUndefined();
    expect(feishuMentionLaunchSnapshot({ ...ctx, sessionGroupBirth: true }, event, false, bot)).toBeUndefined();
    expect(feishuMentionLaunchSnapshot(ctx, event, false, { config: {} })).toBeUndefined();
  });
  it('normalizes a backend incompatibility to EntryAgentConfigError so the route notice keeps the reason', () => {
    const incompatible = {
      config: {
        cliId: 'mojo',
        backendType: 'mojo',
        feishuMentionAgent: { kind: 'cli', selectionKey: 'codex' } as const,
      },
      botOpenId: 'ou_bot',
    };
    expect(() => feishuMentionLaunchSnapshot(ctx, event, false, incompatible as any)).toThrow(EntryAgentConfigError);
    try {
      feishuMentionLaunchSnapshot(ctx, event, false, incompatible as any);
      throw new Error('expected the backend mismatch to reject');
    } catch (error) {
      expect(error).toBeInstanceOf(EntryAgentConfigError);
      expect((error as Error).message).toContain('requires backend');
    }
  });
});
