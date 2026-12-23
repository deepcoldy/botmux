import { describe, expect, it } from 'vitest';
import { agentCommand, feishuMentionLaunchSnapshot, feishuTemplateRequest } from '../src/im/lark/mention-entry-agent.js';
import { explicitTemplate } from '../src/core/agent-template-selector.js';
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

describe('Feishu per-turn explicit Agent alias (/agent_<alias>)', () => {
  const aliases = [
    { alias: 'review', agentId: 'ag_review' },
    { alias: 'gemini', agentId: 'ag_gemini' },
  ];
  const aliasBot = { config: { cliId: 'codex', agentAliases: aliases } as any, botOpenId: 'ou_bot' };

  function aliasData(text: string, withMention = true): any {
    return {
      sender: { sender_type: 'user', sender_id: { open_id: 'ou_person' } },
      message: {
        message_id: 'om_alias_unit',
        chat_id: 'oc_group',
        message_type: 'text',
        content: JSON.stringify({ text: withMention ? `@_user_1 ${text}` : text }),
        ...(withMention ? { mentions: [{ key: '@_user_1', name: 'TestBot', id: { open_id: 'ou_bot' } }] } : {}),
      },
    };
  }

  it('parses the alias and keeps slash-like task text literal as the body', () => {
    expect(agentCommand(aliasData('/agent_review /clear\nsecond line', false), 'cli_test', 'ou_bot'))
      .toEqual({ alias: 'review', body: '/clear\nsecond line' });
    expect(agentCommand(aliasData('/agent_review 审查这个改动'), 'cli_test', 'ou_bot'))
      .toEqual({ alias: 'review', body: '审查这个改动' });
    // Aliases are lowercase-only; an uppercase token is not the alias lane.
    expect(agentCommand(aliasData('/agent_Review 任务', false), 'cli_test', 'ou_bot')).toBeUndefined();
    // A plain message without the command prefix is not an alias request.
    expect(agentCommand(aliasData('review 任务', false), 'cli_test', 'ou_bot')).toBeUndefined();
  });

  it('resolves a mentioned alias to the bound template and returns the task body', () => {
    expect(feishuTemplateRequest(ctx, aliasData('/agent_review 审查这个改动'), false, aliasBot, 0))
      .toEqual({ selected: { kind: 'explicit-template', alias: 'review', agentId: 'ag_review' }, body: '审查这个改动' });
  });

  it('rejects an alias the Bot did not open with a visible error', () => {
    expect(feishuTemplateRequest(ctx, aliasData('/agent_unknown 任务'), false, aliasBot, 0))
      .toEqual({ error: '当前 Bot 未开放模板别名 unknown' });
  });

  it('asks for task content when the alias carries no body and no attachment', () => {
    expect(feishuTemplateRequest(ctx, aliasData('/agent_review'), false, aliasBot, 0))
      .toEqual({ error: '用法：/agent_review 任务内容（也可以附上文件）' });
  });

  it('blocks a different opening template in an existing topic and accepts the same one', () => {
    const otherSession = { entryAgentHit: { agent: { kind: 'template', agentId: 'ag_gemini' } } } as unknown as Session;
    expect(feishuTemplateRequest(ctx, aliasData('/agent_review 换模板'), false, aliasBot, 0, otherSession))
      .toEqual({ error: '当前话题使用其他 Agent 模板，请另开话题。' });
    const sameHitSession = { entryAgentHit: { agent: { kind: 'template', agentId: 'ag_review' } } } as unknown as Session;
    expect(feishuTemplateRequest(ctx, aliasData('/agent_review 继续'), false, aliasBot, 0, sameHitSession))
      .toMatchObject({ selected: { kind: 'explicit-template', agentId: 'ag_review' } });
    // Sessions restored from the launch snapshot use the same comparison.
    const snapshotSession = { cliLaunchSnapshot: { entryAgent: { kind: 'template', agentId: 'ag_review' } } } as unknown as Session;
    expect(feishuTemplateRequest(ctx, aliasData('/agent_review 继续'), false, aliasBot, 0, snapshotSession))
      .toMatchObject({ selected: { agentId: 'ag_review' } });
  });

  it('honours a mentionless command-trigger hit for the same alias', () => {
    const triggerCtx: RoutingContext = { ...ctx, commandTrigger: { cmd: '/agent_review', args: '免@任务' } };
    expect(feishuTemplateRequest(triggerCtx, aliasData('/agent_review 免@任务', false), false, aliasBot, 0))
      .toMatchObject({ selected: { kind: 'explicit-template', alias: 'review', agentId: 'ag_review' }, body: '免@任务' });
  });

  it('lets a prompt-bearing command trigger keep the legacy prompt route', () => {
    const promptCtx: RoutingContext = { ...ctx, commandTrigger: { cmd: '/agent_review', prompt: '固定提示', args: '任务' } };
    expect(feishuTemplateRequest(promptCtx, aliasData('/agent_review 任务', false), false, aliasBot, 0)).toBeUndefined();
  });

  it('stays on the existing route outside the supported entry shapes', () => {
    expect(feishuTemplateRequest(ctx, aliasData('/agent_review 任务'), true, aliasBot, 0)).toBeUndefined();
    expect(feishuTemplateRequest({ ...ctx, chatType: 'p2p' }, aliasData('/agent_review 任务'), false, aliasBot, 0)).toBeUndefined();
    expect(feishuTemplateRequest(ctx, aliasData('/agent_review 任务'), false, { config: {}, botOpenId: 'ou_bot' }, 0)).toBeUndefined();
    const appSender = { ...aliasData('/agent_review 任务'), sender: { sender_type: 'app' } };
    expect(feishuTemplateRequest(ctx, appSender, false, aliasBot, 0)).toBeUndefined();
  });

  it('validates alias bindings through the pure selector', () => {
    expect(explicitTemplate(aliases, 'gemini')).toMatchObject({ kind: 'explicit-template', alias: 'gemini', agentId: 'ag_gemini' });
    expect(() => explicitTemplate(aliases, 'missing')).toThrow('Unknown Agent alias for this entry');
  });
});
