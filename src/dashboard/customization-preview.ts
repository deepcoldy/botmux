/**
 * Read-only, real-renderer prompt preview for the Dashboard customization page.
 * No request data is written to a session, sidecar, bot config or customization
 * store. The caller supplies a complete request-local customization state.
 */
import { t, runWithPromptPreview, type Locale, type PromptPreviewState } from '../i18n/index.js';
import type { CustomizationScope } from '../services/customization-store.js';
import {
  ALL_CLI_IDS,
  createCliAdapterSync,
} from '../adapters/cli/registry.js';
import type { CliId } from '../adapters/cli/types.js';
import { lookupCliDisplayName } from '../adapters/cli/display-names.js';
import { buildBotmuxSystemPromptText } from '../adapters/cli/shared-hints.js';
import { buildMojoPromptPreamble } from '../adapters/backend/mojo-prompt.js';
import {
  builtinSkillBlockForInjectsSessionContext,
  nativeGatewayAskHintBlock,
} from '../skills/injection-mode.js';
import { escapeXmlAttr, escapeXmlTagLikeTokens, escapeXmlText } from '../utils/xml.js';
import {
  buildFollowUpBlocks,
  buildHookEnvelope,
  buildNewTopicBlocks,
  FOLLOW_UP_ENVELOPE_KEYS,
  newTopicHookEnvelope,
  splitSubstituteForHook,
  type FollowUpBlockKey,
  type NewTopicBlockKey,
  type PromptPreviewTurnOverrides,
} from '../core/session-manager.js';
import { sendCompletionHintKey } from '../services/send-completion-hint.js';
import {
  fragmentStages,
  PROMPT_FRAGMENTS,
  type PromptFragmentSpec,
  type PromptStage,
} from '../skills/prompt-fragments.js';
import { wecomCustomizationFragments } from '../im/wecom/contract/prompt-fragments.js';
import { wecomTurnEnvelope, wecomTurnRequest } from '../im/wecom/gateway/bridge/turn-request.js';
import type { WecomBridge } from '../im/wecom/gateway/bridge.js';
import type { WecomBridgePolicy } from '../im/wecom/gateway/bridge/types.js';
import type { WecomInboundMessage } from '../im/wecom/protocol/types.js';
import type { WecomLocalAttachment } from '../im/wecom/gateway/media.js';
import type { ChatContext, LarkAttachment, LarkMention } from '../types.js';
import { readGlobalConfig } from '../global-config.js';

export type PreviewChatMode = 'group-multi-bot' | 'group-solo' | 'dm-solo';
export type PreviewEnvelopeMode = 'auto' | 'hook' | 'inline';
export type PreviewSendKind = 'final' | 'progress' | 'auxiliary';

export interface CustomizationPreviewScenario {
  cliId: CliId;
  replyDelivery: 'send' | 'transcript';
  chatMode: PreviewChatMode;
  attentionSend: boolean;
  triggerUserAuth: boolean;
  larkTool: boolean;
  whiteboard: boolean;
  chatContext: boolean;
  attachments: boolean;
  summaryMemory: boolean;
  summaryMemoryPath?: string;
  workflowHint: boolean;
  noVisibleOutputHint: boolean;
  crossPrincipalInterruption: boolean;
  /** Render one real personal-substitute trigger, including its saved prompt. */
  personalSubstitute: boolean;
  promptInjection: 'default' | 'none';
  envelopeMode: PreviewEnvelopeMode;
  sendKind: PreviewSendKind;
  unifiedReply: boolean;
}

export type PreviewChannelKind = 'system-prompt' | 'hook-additional-context' | 'pty-inline' | 'terminal-echo';
export interface CustomizationPreviewChannel {
  id: string;
  label: string;
  channelKind: PreviewChannelKind;
  text: string;
  charCount: number;
  estTokens: number;
  fragmentKeys: string[];
}
export interface CustomizationPreviewResult {
  stage: PromptStage;
  locale: Locale;
  scope: CustomizationScope;
  scenario: CustomizationPreviewScenario;
  hookMode: boolean;
  pathSummary: string;
  activeKeys: string[];
  inactiveReasons: Record<string, string>;
  channels: CustomizationPreviewChannel[];
}

export class CustomizationPreviewInputError extends Error {}

function object(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new CustomizationPreviewInputError('bad_scenario');
  return value as Record<string, unknown>;
}
function bool(raw: Record<string, unknown>, key: string, fallback: boolean): boolean {
  const value = raw[key];
  if (value === undefined) return fallback;
  if (typeof value !== 'boolean') throw new CustomizationPreviewInputError(`bad_${key}`);
  return value;
}
function choice<T extends string>(raw: Record<string, unknown>, key: string, values: readonly T[], fallback: T): T {
  const value = raw[key];
  if (value === undefined) return fallback;
  if (typeof value !== 'string' || !values.includes(value as T)) throw new CustomizationPreviewInputError(`bad_${key}`);
  return value as T;
}

/** Validate and fill every decisive dimension, so the frontend never has to
 * duplicate a default or infer an injection branch from fragment metadata. */
export function parseCustomizationPreviewScenario(value: unknown): CustomizationPreviewScenario {
  const raw = object(value);
  const cliId = raw.cliId === undefined ? 'claude-code' : raw.cliId;
  if (typeof cliId !== 'string' || !(ALL_CLI_IDS as readonly string[]).includes(cliId)) {
    throw new CustomizationPreviewInputError('unknown_cli');
  }
  const summaryMemoryPath = raw.summaryMemoryPath;
  if (summaryMemoryPath !== undefined && (typeof summaryMemoryPath !== 'string' || summaryMemoryPath.length > 500)) {
    throw new CustomizationPreviewInputError('bad_summaryMemoryPath');
  }
  return {
    cliId: cliId as CliId,
    replyDelivery: choice(raw, 'replyDelivery', ['send', 'transcript'] as const, 'send'),
    chatMode: choice(raw, 'chatMode', ['group-multi-bot', 'group-solo', 'dm-solo'] as const, 'group-multi-bot'),
    attentionSend: bool(raw, 'attentionSend', true),
    triggerUserAuth: bool(raw, 'triggerUserAuth', false),
    larkTool: bool(raw, 'larkTool', false),
    whiteboard: bool(raw, 'whiteboard', false),
    chatContext: bool(raw, 'chatContext', false),
    attachments: bool(raw, 'attachments', false),
    summaryMemory: bool(raw, 'summaryMemory', false),
    ...(typeof summaryMemoryPath === 'string' && summaryMemoryPath.trim() ? { summaryMemoryPath: summaryMemoryPath.trim() } : {}),
    workflowHint: bool(raw, 'workflowHint', false),
    noVisibleOutputHint: bool(raw, 'noVisibleOutputHint', false),
    crossPrincipalInterruption: bool(raw, 'crossPrincipalInterruption', false),
    personalSubstitute: bool(raw, 'personalSubstitute', false),
    promptInjection: choice(raw, 'promptInjection', ['default', 'none'] as const, 'default'),
    envelopeMode: choice(raw, 'envelopeMode', ['auto', 'hook', 'inline'] as const, 'auto'),
    sendKind: choice(raw, 'sendKind', ['final', 'progress', 'auxiliary'] as const, 'final'),
    unifiedReply: bool(raw, 'unifiedReply', false),
  };
}

const SAMPLE_SESSION_ID = 'preview_session';
const SAMPLE_TEXT_ZH = '请帮我检查这个改动。';
const SAMPLE_TEXT_EN = 'Please review this change.';
const SAMPLE_ATTACHMENT: LarkAttachment = { type: 'image', path: '/tmp/botmux-preview/example.png', name: 'example.png' };
const SAMPLE_SENDER = { openId: 'ou_preview_user', type: 'user' as const, name: 'Preview User' };
const SAMPLE_BOTS = [
  { name: 'preview-peer', displayName: 'Preview Peer', openId: 'ou_preview_peer' },
  { name: 'preview-helper', displayName: 'Preview Helper', openId: 'ou_preview_helper' },
];
const SAMPLE_CHAT_CONTEXT: ChatContext = {
  chatId: 'oc_preview_chat', name: 'Preview Group', description: 'Untrusted chat description', mode: 'group', fetchStatus: 'ok',
};

function unique(values: readonly string[]): string[] {
  return [...new Set(values)];
}
function inStage(spec: PromptFragmentSpec, stage: PromptStage): boolean {
  return fragmentStages(spec).includes(stage);
}
function textMetrics(text: string): { charCount: number; estTokens: number } {
  const charCount = Array.from(text).length;
  // Deliberately rough and local: CJK is commonly close to one token per char;
  // other text is nearer four chars/token. No model/tokenizer request is made.
  const cjk = (text.match(/[㐀-鿿豈-﫿]/g) ?? []).length;
  return { charCount, estTokens: text ? Math.max(1, Math.ceil(cjk + (text.length - cjk) / 4)) : 0 };
}
function channel(
  id: string,
  label: string,
  channelKind: PreviewChannelKind,
  text: string,
  fragmentKeys: readonly string[],
): CustomizationPreviewChannel | undefined {
  if (!text) return undefined;
  return { id, label, channelKind, text, ...textMetrics(text), fragmentKeys: unique(fragmentKeys) };
}

/** Which generated block a curated fragment renders into. This is attribution
 * only; block text and branch selection still come from session-manager. */
const FRAGMENT_BLOCK_SOURCES: Readonly<Record<string, readonly string[]>> = {
  routing_system: ['routing', 'skill'],
  routing_shell: ['routing'],
  identity: ['identity'],
  available_bots: ['availableBots'],
  attachments: ['attachments'],
  envelope: ['userMessage'],
  sender_note: ['senderNote'],
  credentials: ['credentials'],
  chat_context: ['chatContextPolicy'],
  summary_memory: ['summaryMemory'],
  group_task: ['groupJoin'],
  whiteboard_block: ['whiteboard'],
  whiteboard_hints: ['routing'],
  followup: ['reminder', 'formatting', 'attentionPolicy'],
  xpi_replay: ['userMessage'],
};

interface RecordedPromptKey {
  key: string;
  text: string;
}

function renderedTextVariants(text: string): string[] {
  return unique([
    text, text.trim(), escapeXmlTagLikeTokens(text), escapeXmlText(text), escapeXmlAttr(text),
  ]).filter(Boolean);
}

function makeBlockKeyResolver(catalog: readonly PromptFragmentSpec[], stage: PromptStage, recorded: readonly RecordedPromptKey[]) {
  const byKey = new Map(catalog.map(spec => [spec.key, spec]));
  const textByKey = new Map<string, string[]>();
  for (const entry of recorded) {
    textByKey.set(entry.key, unique([...(textByKey.get(entry.key) ?? []), ...renderedTextVariants(entry.text)]));
  }
  const known = [...textByKey.keys()].filter(key => {
    const spec = byKey.get(key);
    return spec && inStage(spec, stage);
  });
  return (blockKey: string, blockText: string): string[] => known.filter(key => {
    const spec = byKey.get(key)!;
    if (FRAGMENT_BLOCK_SOURCES[spec.block]?.includes(blockKey) !== true) return false;
    return (textByKey.get(key) ?? []).some(text => blockText.includes(text));
  });
}

function transcriptVariant(key: string): boolean {
  return key.includes('_transcript') || key.endsWith('.intro_transcript');
}
function standardSendVariant(key: string): boolean {
  return [
    'ai.routing.intro', 'ai.shell.intro', 'ai.shell.when_to_send',
    'ai.whiteboard.block_tail_send', 'ai.whiteboard.hint_send_shell', 'ai.whiteboard.hint_send_system',
  ].includes(key);
}

const SEND_ONLY_ROUTING_KEYS = new Set([
  'ai.routing.usage_send', 'ai.routing.usage_mention_gate', 'ai.routing.usage_attachments',
  'ai.routing.feedback_response_kind', 'ai.routing.no_visible_output_ok',
  'ai.shell.commands_are_shell', 'ai.shell.how_to_send', 'ai.shell.multiline_heredoc',
  'ai.shell.heredoc_example', 'ai.shell.mention_gate', 'ai.shell.no_visible_output_ok',
]);

function inactiveReason(
  spec: PromptFragmentSpec,
  scenario: CustomizationPreviewScenario,
  stage: PromptStage,
  scope: CustomizationScope,
  state: PromptPreviewState,
  injectsSessionContext: boolean,
  hookMode: boolean,
): string {
  const key = spec.key;
  if (scope === 'wecom') {
    if (key === 'wecom.task.delivery_auto' && scenario.replyDelivery !== 'transcript') return '当前为标准 send 模式，自动回包说明不注入';
    if (key === 'wecom.task.delivery_self_send' && scenario.replyDelivery !== 'send') return '当前为自动转发 transcript 模式，模型自行发送说明不注入';
    if (key === 'wecom.task.channel_private' && scenario.chatMode !== 'dm-solo') return '当前不是企业微信私聊';
    if (key === 'wecom.task.channel_group' && scenario.chatMode === 'dm-solo') return '当前是私聊，群聊通道说明不注入';
    if (key === 'wecom.task.mention_peers' && scenario.chatMode !== 'group-multi-bot') return '当前群聊没有可转交的同机 Bot';
    if (key === 'wecom.task.mention_relay') return '当前不是由同机 Bot @ 转交的任务';
    if (key === 'wecom.task.attachments' && !scenario.attachments) return '本轮没有附件';
    if (key === 'wecom.task.forwarded_chat') return '本轮没有转发的群聊记录';
  }
  if (scenario.promptInjection === 'none') {
    if (stage === 'send') return '零注入不抑制 send 终端反馈；当前回执分支未命中';
    if (scope === 'wecom') return '零注入仅抑制专用 core 通用提示；该网关或核心片段当前未生效';
    return '零注入模式：核心会话框架提示词已抑制';
  }
  if (stage === 'send') {
    if (scenario.replyDelivery === 'transcript') return '自动转发 transcript 的普通 send 回执不追加提示';
    if (key === 'ai.send.after_success_unified') {
      return scenario.sendKind !== 'progress' ? '仅 progress 回执使用统一卡片提示' : '本轮 progress 未走统一回复卡片';
    }
    const ownKind = key.endsWith('_hint') ? 'final' : key.endsWith('_auxiliary') ? 'auxiliary' : 'progress';
    return `当前预览的是 ${scenario.sendKind} 回执，此为 ${ownKind} 分支`;
  }
  if (scenario.cliId === 'mojo'
    && ['routing_system', 'routing_shell', 'identity', 'whiteboard_hints', 'credentials'].includes(spec.block)) {
    return 'Mojo 使用 MojoBackend.decorate 的 operator / skill / 格式提示，不注入通用 routing、identity 或凭证系统提示';
  }
  if (spec.block === 'routing_system' && !injectsSessionContext && !key.startsWith('ai.credentials.')) {
    return '当前 CLI 走 Shell 首轮内联路径，不注入系统提示版';
  }
  if (spec.block === 'routing_shell' && injectsSessionContext) {
    return '当前 CLI 走系统提示路径，不走 Shell 首轮内联路径';
  }
  if (key.includes('human_blocker') && !scenario.attentionSend) return '当前场景不支持 --attention 举手';
  if (key === 'ai.followup.attention_unsupported' && scenario.attentionSend) return '当前场景支持 --attention，无需注入禁止举手提醒';
  if (transcriptVariant(key) && scenario.replyDelivery !== 'transcript') return '当前为标准 send 模式，此分支仅自动转发 transcript 生效';
  if (standardSendVariant(key) && scenario.replyDelivery === 'transcript') return '当前为自动转发 transcript 模式，此标准 send 分支不注入';
  if (key === 'ai.routing.human_blocker_transcript') return '当前不满足 transcript + 原生技能通道 + attention 的组合条件';
  if (key === 'ai.routing.human_blocker' && scenario.replyDelivery === 'transcript') return '当前 transcript 且原生技能通道可用，改用技能指针版';
  if (key === 'ai.routing.human_blocker_transcript_finish') return '仅 transcript 的完整举手兜底分支需要防双发收尾';
  if (key === 'ai.shell.send_without_skill_transcript') return '当前 CLI 有原生技能通道，或不在 transcript 模式';
  if (scenario.replyDelivery === 'transcript' && SEND_ONLY_ROUTING_KEYS.has(key)) return '当前为自动转发 transcript 模式，此标准 send 分支不注入';
  if (key === 'ai.followup.feishu_safe_emphasis' && stage === 'followup') return '该格式规则已在首轮 / 冷 refork 声明，普通续轮不重复';
  if (key === 'ai.routing.workflow_hint' && !scenario.workflowHint) return 'Workflow 功能开关未开启';
  if (spec.block === 'whiteboard_block' && !scenario.whiteboard) return '未启用并绑定白板';
  if (spec.block === 'whiteboard_hints') {
    if (!scenario.whiteboard) return '未启用白板，首轮不附加白板单行提示';
    return injectsSessionContext ? '当前走系统提示路径，此 Shell 白板提示不注入' : '当前走 Shell 路径，此系统提示白板提示不注入';
  }
  if (key === 'ai.chat_context.policy' && !scenario.chatContext) return '未提供群名 / 群描述上下文';
  if (spec.block === 'summary_memory' && !scenario.summaryMemory) return '未开启 /summary 记忆';
  if (spec.block === 'attachments' && !scenario.attachments) return '本轮没有附件';
  if (spec.block === 'available_bots' && scenario.chatMode !== 'group-multi-bot') return '单 Bot / 单聊场景没有可协作 Bot 名册';
  if (spec.block === 'group_task') return '仅 /g 带任务建群的首轮，当前为普通话题';
  if (key === 'xpi.replay.prompt') return '仅采纳 XPI 建议后的重放轮，当前为普通消息';
  if (spec.block === 'credentials') {
    if (!scenario.triggerUserAuth) return '未开启按触发人鉴权';
    if (key === 'ai.credentials.bytecloud_mixed_mode') return '当前未启用 ByteCloud 混合身份模式';
    if (key === 'ai.credentials.turn_speakers') return '本轮没有多位可切换身份的发言人';
    if (scenario.larkTool && ['ai.credentials.on_auth_failure', 'ai.credentials.on_auth_link', 'ai.credentials.on_missing_scope'].includes(key)) {
      return 'lark-cli 使用托管绑定，不注入旧版授权流程';
    }
  }
  if (key === 'ai.cursor.sender_note') {
    return scenario.cliId !== 'cursor' ? '仅 Cursor 且本轮有 sender 标签时注入' : 'transcript + solo 裸文本模式没有 sender 标签';
  }
  if (key === 'ai.bridge.attachments_label') {
    if (scenario.replyDelivery !== 'transcript' || scenario.chatMode === 'group-multi-bot') return '仅 transcript + solo 裸文本模式折进正文';
    return '本轮没有附件';
  }
  if (key === 'ai.bridge.mentions_label') {
    if (scenario.replyDelivery !== 'transcript' || scenario.chatMode === 'group-multi-bot') return '仅 transcript + solo 裸文本模式折进正文';
    return '本轮没有 @ 提及';
  }
  if (spec.block === 'identity') {
    if (spec.key === 'ai.identity.short_routing' && injectsSessionContext) return '系统提示路径已包含完整身份规则，不重复注入精简版';
    if (scenario.replyDelivery === 'transcript' && scenario.chatMode !== 'group-multi-bot') return 'transcript + solo 会话只保留身份，不注入多 Bot 归属规则';
    if (key === 'ai.identity.unknown') return '预览身份的名称与 open_id 均已提供，无需兜底文本';
    if (key === 'ai.identity.mention_must' && scenario.cliId === 'doubao' && scenario.replyDelivery === 'transcript') return 'Doubao transcript 不教 botmux send，省略 @ 协作发送规则';
  }
  if (key === 'ai.followup.reminder_no_transport') return '当前是有传输的普通会话，不是 no-transport 程序会话';
  if (key === 'ai.followup.reminder_native_gateway') return '当前不是原生通道网关的 no-transport 会话';
  if (scenario.replyDelivery === 'transcript' && spec.block === 'followup'
    && key !== 'ai.followup.feishu_safe_emphasis' && key !== 'ai.followup.attention_unsupported') {
    return '自动转发 transcript 模式不注入 Per-Turn 发送提醒';
  }
  if (key === 'ai.followup.reminder_hook' && !hookMode) return '当前为 PTY 内联模式，未走 Hook 离带注入';
  if (spec.block === 'followup' && hookMode && key !== 'ai.followup.feishu_safe_emphasis'
    && key !== 'ai.followup.attention_unsupported') return '当前走 Hook，其他Per-Turn 系统提醒措辞不注入';
  const forced = (conditionKey: string): boolean | undefined => state.enabled ? state.conditionalLines?.[conditionKey] : undefined;
  if (key === 'ai.routing.no_visible_output_ok' || key === 'ai.shell.no_visible_output_ok') {
    const condition = forced('ai.routing.no_visible_output_ok');
    if (condition === false) return '条件行已强制隐藏';
    if (!(condition ?? scenario.noVisibleOutputHint)) return '「无可见输出」防重发开关未开启';
    if (scenario.replyDelivery === 'transcript') return '自动转发 transcript 模式不注入这条 send 防重发提示';
  }
  if (key === 'ai.routing.xpi_as_hint' || key === 'ai.shell.xpi_as_hint') {
    const condition = forced('ai.routing.xpi_as_hint');
    if (condition === false) return '条件行已强制隐藏';
    if (!(condition ?? scenario.crossPrincipalInterruption)) return '跨主体插队 XPI 开关未开启';
    if (scenario.replyDelivery === 'transcript' && scenario.chatMode !== 'group-multi-bot') return 'transcript + solo 会话没有跨 Bot 发送，省略 XPI 提示';
  }
  if (key === 'ai.followup.reminder_no_resend') {
    const condition = forced('ai.followup.reminder_no_resend');
    if (condition === false) return '条件行已强制隐藏';
    if (!(condition ?? scenario.noVisibleOutputHint)) return '「无可见输出」防重发开关未开启，使用默认Per-Turn 系统提醒';
  }
  if (key === 'ai.followup.reminder') {
    const condition = forced('ai.followup.reminder_no_resend');
    if (condition ?? scenario.noVisibleOutputHint) return '防重发提示开启，默认Per-Turn 系统提醒由防重发版替代';
  }
  return spec.gateLabel ?? '当前场景条件未命中';
}

function previewPathSummary(stage: PromptStage, scenario: CustomizationPreviewScenario, injects: boolean, hook: boolean, scope: CustomizationScope): string {
  const cliLabel = scenario.cliId === 'claude-code' ? 'Claude Code' : scenario.cliId === 'traex' ? 'TraeX' : lookupCliDisplayName(scenario.cliId) ?? scenario.cliId;
  if (scenario.promptInjection === 'none') {
    if (stage === 'send') return '零注入仅抑制核心会话提示；botmux send 成功后的终端反馈仍按回复模式展示。';
    if (scope === 'wecom') return '零注入仅抑制专用 core 的通用会话提示；企业微信网关的 <botmux_task> 可信说明仍保留。';
    return '零注入模式：核心会话框架提示词已抑制；仅用户原文与必要附件元数据进入 PTY。';
  }
  if (stage === 'send') return scenario.replyDelivery === 'transcript'
    ? '发送之后：transcript 普通 send 只保留事实回执，不追加框架提示。'
    : '发送之后：botmux send 的后续指令经终端回显交给模型。';
  if (scenario.cliId === 'mojo') {
    return `Mojo · ${stage === 'new' ? '会话开始' : '每条新消息'}：MojoBackend.decorate 每轮前置 operator / skill / 格式提示，用户原文与本轮上下文随后进入同一请求。`;
  }
  const prefix = scope === 'wecom' ? '企业微信网关指令 + 专用 core'
    : scenario.personalSubstitute ? `${cliLabel} · 个人替身触发回合（含已保存 customPrompt）` : cliLabel;
  if (stage === 'new' && injects) {
    return `${prefix} · 会话开始：系统规则走系统提示参数（Claude Code 为 --append-system-prompt）${hook ? '，本轮上下文走 UserPromptSubmit Hook（终端不可见）' : ''}，用户原文走 PTY${hook ? '' : '内联信封'}。`;
  }
  if (hook) return `${prefix} · ${stage === 'new' ? '会话开始' : '每条新消息'}：本轮上下文走 UserPromptSubmit Hook，用户原文走 PTY。`;
  return `${prefix} · ${stage === 'new' ? '会话开始' : '每条新消息'}：规则与上下文随 PTY ${stage === 'new' ? '首轮' : '消息'}内联。`;
}

function renderWecomGateway(
  state: PromptPreviewState,
  skillBodies: Readonly<Record<string, string | undefined>> | undefined,
  scenario: CustomizationPreviewScenario,
  stage: PromptStage,
  locale: Locale,
): { text: string; keys: string[] } {
  const keys: string[] = [];
  const message: WecomInboundMessage = {
    messageId: 'preview_message', userId: 'preview_user', conversationId: 'preview_conversation',
    chatType: scenario.chatMode === 'dm-solo' ? 'single' : 'group',
    text: locale === 'en' ? SAMPLE_TEXT_EN : SAMPLE_TEXT_ZH,
    replyContext: { requestId: 'preview_request' }, attachments: [],
  };
  const attachments: WecomLocalAttachment[] | undefined = scenario.attachments
    ? [{ type: 'image', path: '/tmp/botmux-preview/example.png', name: 'example.png' }]
    : undefined;
  const policy = {
    replyDelivery: scenario.replyDelivery,
    cli: scenario.cliId,
    botToBotMention: scenario.chatMode === 'group-multi-bot',
  } as WecomBridgePolicy;
  const bridge = {
    options: { botId: 'preview_bot' },
    mentionablePeers: () => scenario.chatMode === 'group-multi-bot' ? [{ name: 'Preview Peer' }] : [],
  } as unknown as WecomBridge;
  const text = runWithPromptPreview({ state, skillBodies, onKey: key => keys.push(key) }, () => wecomTurnRequest.call(bridge, {
    message,
    key: 'preview_turn',
    envelope: wecomTurnEnvelope(message.text),
    policy,
    ...(stage === 'followup' ? { sessionId: SAMPLE_SESSION_ID } : {}),
    attachments,
  }).request.instruction ?? '');
  return { text, keys };
}

function previewBuiltinSkillBlock(input: {
  scope: CustomizationScope;
  cliId: CliId;
  locale: Locale;
  whiteboard: boolean;
}): string | undefined {
  const { scope, cliId, locale, whiteboard } = input;
  if (cliId === 'claude-code') return undefined;
  // A native gateway core offers no built-in skills. Every system-prompt CLI
  // except Claude (which takes questions through its hook) receives the same
  // ask-hint fallback as the live adapters/helper.
  if (scope === 'wecom') return nativeGatewayAskHintBlock(locale);
  if (cliId === 'pi' || cliId === 'oh-my-pi') return undefined;
  if (!['mojo', 'codebuddy', 'qodercli', 'genius', 'grok'].includes(cliId)) return undefined;
  return builtinSkillBlockForInjectsSessionContext(undefined, locale, {
    asksViaHook: false,
    whiteboardEnabled: whiteboard,
    hasRoutingBlock: cliId !== 'mojo',
    launch: { cliId, backendType: cliId === 'mojo' ? 'mojo' : 'tmux' },
  });
}

export function buildCustomizationPreview(input: {
  stage: PromptStage;
  locale: Locale;
  scope: CustomizationScope;
  scenario: CustomizationPreviewScenario;
  state: PromptPreviewState;
  skillBodies?: Readonly<Record<string, string | undefined>>;
}): CustomizationPreviewResult {
  const { stage, locale, scope, scenario, state, skillBodies } = input;
  const catalog = scope === 'wecom' ? wecomCustomizationFragments() : PROMPT_FRAGMENTS;
  const byKey = new Map(catalog.map(spec => [spec.key, spec]));
  const adapter = createCliAdapterSync(scenario.cliId);
  const injects = adapter.injectsSessionContext === true;
  const hookMode = scenario.promptInjection !== 'none'
    && scenario.envelopeMode !== 'inline'
    && adapter.supportsInvisiblePromptHook === true;
  const channels: CustomizationPreviewChannel[] = [];

  if (stage === 'send') {
    const keys: string[] = [];
    const key = sendCompletionHintKey(scenario.sendKind, scenario.unifiedReply, undefined, scenario.replyDelivery);
    const text = key ? runWithPromptPreview({ state, skillBodies, onKey: k => keys.push(k) }, () => t(key, undefined, locale)) : '';
    const rendered = channel('send-feedback', 'botmux send · 成功后的终端提示', 'terminal-echo', text,
      unique(keys).filter(k => byKey.has(k) && inStage(byKey.get(k)!, stage)));
    if (rendered) channels.push(rendered);
  } else {
    const preview: PromptPreviewTurnOverrides = {
      replyDelivery: scenario.personalSubstitute ? 'transcript' : scenario.replyDelivery,
      attentionSendSupported: scenario.attentionSend,
      whiteboard: scenario.whiteboard,
      summaryMemory: scope === 'wecom' ? false : scenario.summaryMemory,
      summaryMemoryPath: scenario.summaryMemoryPath,
      workflowHint: scenario.workflowHint,
      noVisibleOutputHint: scenario.noVisibleOutputHint,
      crossPrincipalInterruption: scenario.crossPrincipalInterruption,
      triggerUserAuth: scenario.triggerUserAuth ? { enabled: true, tools: ['lark-cli'] } : undefined,
      larkToolAppId: scenario.larkTool ? 'cli_preview_bot' : undefined,
      noTransport: scope === 'wecom',
      nativeGateway: scope === 'wecom',
    };
    const featureOverrides = {
      whiteboard: scenario.whiteboard,
      workflowHint: scenario.workflowHint,
      noVisibleOutputHint: scenario.noVisibleOutputHint,
      crossPrincipalInterruption: scenario.crossPrincipalInterruption,
    };
    const systemKeys: string[] = [];
    const mojoPreamble = scenario.cliId === 'mojo' && scenario.promptInjection === 'default';
    const sharedSystemPrompt = stage === 'new' && injects && scenario.cliId !== 'mojo'
      && scenario.promptInjection === 'default';
    const systemText = mojoPreamble || sharedSystemPrompt
      ? runWithPromptPreview({ state, skillBodies, onKey: key => systemKeys.push(key) }, () => {
        const builtinSkillBlock = previewBuiltinSkillBlock({
          scope, cliId: scenario.cliId, locale, whiteboard: scenario.whiteboard,
        });
        if (mojoPreamble) return buildMojoPromptPreamble({ builtinSkillBlock });
        return buildBotmuxSystemPromptText({
          locale,
          botName: scope === 'wecom' ? undefined : 'Preview Bot',
          botOpenId: scope === 'wecom' ? undefined : 'ou_preview_bot',
          noTransport: scope === 'wecom',
          attentionSendSupported: scenario.attentionSend,
          triggerUserAuth: preview.triggerUserAuth,
          larkToolAppId: preview.larkToolAppId,
          replyDelivery: scenario.personalSubstitute ? 'transcript' : scenario.replyDelivery,
          solo: scenario.chatMode !== 'group-multi-bot',
          cliId: scenario.cliId,
          featureOverrides,
          builtinSkillBlock,
        });
      })
      : '';
    const system = channel(
      mojoPreamble ? 'mojo-preamble' : 'system-prompt',
      mojoPreamble ? 'MojoBackend.decorate · 每轮前置提示'
        : injects && scenario.cliId === 'claude-code' ? '--append-system-prompt · 系统规则'
          : 'CLI 系统提示参数 · 系统规则',
      'system-prompt', systemText,
      unique(systemKeys).filter(k => byKey.has(k) && inStage(byKey.get(k)!, stage)),
    );
    if (system) channels.push(system);

    if (scope === 'wecom') {
      const gateway = renderWecomGateway(state, skillBodies, scenario, stage, locale);
      const gatewayChannel = channel('wecom-task', '企业微信网关 · <botmux_task> 可信说明', 'hook-additional-context', gateway.text,
        unique(gateway.keys).filter(k => byKey.has(k) && inStage(byKey.get(k)!, stage)));
      if (gatewayChannel) channels.push(gatewayChannel);
    }

    const blockKeys: RecordedPromptKey[] = [];
    const attachments = scenario.attachments && scope !== 'wecom' ? [SAMPLE_ATTACHMENT] : undefined;
    const mentions: LarkMention[] | undefined = undefined;
    const availableBots = scenario.chatMode === 'group-multi-bot' && scope !== 'wecom' ? SAMPLE_BOTS : undefined;
    const text = locale === 'en' ? SAMPLE_TEXT_EN : SAMPLE_TEXT_ZH;
    const personal = scenario.personalSubstitute && scope !== 'wecom'
      ? readGlobalConfig().personalSubstitute : undefined;
    const substituteTrigger = scenario.personalSubstitute && scope !== 'wecom' ? {
      target: { openId: 'ou_preview_owner', name: 'Preview Owner' },
      disclosure: 'prefix' as const,
      personalSubstitute: true as const,
      replyAsOwner: true,
      ...(personal?.customPrompt ? { customPrompt: personal.customPrompt } : {}),
    } : undefined;
    const opts = {
      promptInjection: scenario.promptInjection,
      whiteboardId: scenario.whiteboard ? 'wb_preview' : undefined,
      solo: scenario.chatMode !== 'group-multi-bot',
      chatContext: scenario.chatContext && scope !== 'wecom' ? SAMPLE_CHAT_CONTEXT : undefined,
      preview,
      attentionSendSupported: scenario.attentionSend,
      turnId: 'preview_turn',
      sessionBackendType: 'tmux' as const,
      substituteTrigger,
    };
    const renderedBlocks = runWithPromptPreview({ state, skillBodies, onKey: (key, renderedText) => blockKeys.push({ key, text: renderedText }) }, () => stage === 'new'
      ? buildNewTopicBlocks(
        text, SAMPLE_SESSION_ID, scenario.cliId, undefined, attachments, mentions, availableBots,
        undefined, scope === 'wecom' ? undefined : { name: 'Preview Bot', openId: 'ou_preview_bot' },
        locale, scope === 'wecom' ? undefined : SAMPLE_SENDER, opts, hookMode,
      )
      : buildFollowUpBlocks(text, SAMPLE_SESSION_ID, {
        ...opts,
        cliId: scenario.cliId,
        locale,
        attachments,
        mentions,
        sender: scope === 'wecom' ? undefined : SAMPLE_SENDER,
      }, hookMode));
    const blocks = hookMode ? splitSubstituteForHook(renderedBlocks, substituteTrigger, mentions) : renderedBlocks;
    const resolveBlockKeys = makeBlockKeyResolver(catalog, stage, blockKeys);
    if (stage === 'new') {
      const typed = blocks as Array<{ key: NewTopicBlockKey; text: string }>;
      const split = hookMode ? newTopicHookEnvelope(typed, scenario.cliId, () => true) : undefined;
      const hookBlocks = split ? typed.filter(block => split.keys.has(block.key)) : [];
      const ptyBlocks = split ? typed.filter(block => !split.keys.has(block.key)) : typed;
      const hook = channel('opening-hook', 'UserPromptSubmit Hook · additionalContext（终端不可见）', 'hook-additional-context', split?.envelope ?? '',
        hookBlocks.flatMap(block => resolveBlockKeys(block.key, block.text)));
      if (hook) channels.push(hook);
      const pty = channel('opening-pty', hookMode ? 'PTY · 用户原文与稳定上下文' : 'PTY · 首轮完整内联输入', 'pty-inline',
        ptyBlocks.map(block => block.text).join('\n\n'), ptyBlocks.flatMap(block => resolveBlockKeys(block.key, block.text)));
      if (pty) channels.push(pty);
    } else {
      const typed = blocks as Array<{ key: FollowUpBlockKey; text: string }>;
      const hookBlocks = hookMode ? typed.filter(block => FOLLOW_UP_ENVELOPE_KEYS.has(block.key)) : [];
      const ptyBlocks = hookMode ? typed.filter(block => !FOLLOW_UP_ENVELOPE_KEYS.has(block.key)) : typed;
      const hookText = hookMode ? buildHookEnvelope(typed, FOLLOW_UP_ENVELOPE_KEYS, scenario.cliId) : '';
      const hook = channel('followup-hook', 'UserPromptSubmit Hook · additionalContext（终端不可见）', 'hook-additional-context', hookText,
        hookBlocks.flatMap(block => resolveBlockKeys(block.key, block.text)));
      if (hook) channels.push(hook);
      const pty = channel('followup-pty', hookMode ? 'PTY · 用户原文与稳定上下文' : 'PTY · 本轮完整内联输入', 'pty-inline',
        ptyBlocks.map(block => block.text).join('\n\n'), ptyBlocks.flatMap(block => resolveBlockKeys(block.key, block.text)));
      if (pty) channels.push(pty);
    }
  }

  const activeKeys = unique(channels.flatMap(item => item.fragmentKeys));
  const active = new Set(activeKeys);
  const inactiveReasons: Record<string, string> = {};
  for (const spec of catalog) {
    if (!inStage(spec, stage) || active.has(spec.key)) continue;
    inactiveReasons[spec.key] = inactiveReason(spec, scenario, stage, scope, state, injects, hookMode);
  }
  return {
    stage, locale, scope, scenario, hookMode,
    pathSummary: previewPathSummary(stage, scenario, injects, hookMode, scope),
    activeKeys, inactiveReasons, channels,
  };
}
