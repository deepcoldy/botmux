import { CLI_OPTIONS } from '../../setup/bot-config-editor.js';
import type { PromptStage } from '../../skills/prompt-fragments.js';

export type PreviewChatMode = 'group-multi-bot' | 'group-solo' | 'dm-solo';
export interface CustomizationScenario {
  cliId: string;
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
  personalSubstitute: boolean;
  promptInjection: 'default' | 'none';
  envelopeMode: 'auto' | 'hook' | 'inline';
  sendKind: 'final' | 'progress' | 'auxiliary';
  unifiedReply: boolean;
}

export const DEFAULT_CUSTOMIZATION_SCENARIO: CustomizationScenario = {
  cliId: 'claude-code', replyDelivery: 'send', chatMode: 'group-multi-bot',
  attentionSend: true, triggerUserAuth: false, larkTool: false,
  whiteboard: false, chatContext: false, attachments: false, summaryMemory: false,
  workflowHint: false, noVisibleOutputHint: false, crossPrincipalInterruption: false,
  personalSubstitute: false,
  promptInjection: 'default', envelopeMode: 'auto', sendKind: 'final', unifiedReply: false,
};

export function zeroInjectionPreviewNotice(stage: PromptStage, scope: 'feishu' | 'wecom'): string {
  if (stage === 'send') return '零注入仅抑制核心会话提示；send 成功后的终端反馈仍按实际回复模式保留。';
  if (scope === 'wecom') return '零注入仅抑制专用 core 的通用会话提示；企业微信网关的可信任务说明仍保留。';
  return '零注入模式：核心会话框架提示词已抑制，仅保留用户原文与必要附件元数据。';
}

export interface CustomizationBotOption {
  larkAppId: string;
  botName: string;
  displayName?: string | null;
  cliId?: string;
  replyDelivery?: 'send' | 'transcript' | null;
  replyDeliveryDefault?: 'send' | 'transcript' | null;
  promptInjection?: 'default' | 'none';
  triggerUserAuth?: { enabled?: boolean; tools?: string[] } | null;
  larkToolBinding?: boolean;
  summaryMemory?: boolean;
  summaryMemoryPath?: string;
}

/** Only the scenario fields already exposed by /api/bots are copied. No Bot
 * credential, env, app secret or arbitrary config object enters preview state. */
export function scenarioFromBot(current: CustomizationScenario, bot: CustomizationBotOption): CustomizationScenario {
  const cliId = CLI_OPTIONS.some(option => option.id === bot.cliId) ? bot.cliId! : current.cliId;
  const auth = bot.triggerUserAuth?.enabled === true;
  return {
    ...current,
    cliId,
    replyDelivery: bot.replyDelivery ?? bot.replyDeliveryDefault ?? (cliId === 'doubao' ? 'transcript' : 'send'),
    promptInjection: bot.promptInjection ?? 'default',
    triggerUserAuth: auth,
    larkTool: auth && bot.larkToolBinding !== false && (bot.triggerUserAuth?.tools?.includes('lark-cli') ?? false),
    summaryMemory: bot.summaryMemory === true,
    summaryMemoryPath: bot.summaryMemoryPath?.trim() || undefined,
    envelopeMode: 'auto',
  };
}

/** A best-effort jump to the selected mutually-exclusive/conditional branch.
 * Special event-only rows (for example XPI replay) intentionally offer no jump. */
export function scenarioPatchForFragment(key: string, block: string): Partial<CustomizationScenario> | null {
  // Event-only rows cannot be made active by the exposed ordinary-turn model.
  if ([
    'ai.identity.unknown', 'ai.available_bots.hint_collapsed', 'ai.available_bots.collapsed_line',
    'ai.credentials.bytecloud_mixed_mode', 'ai.credentials.turn_speakers',
    'ai.whiteboard.block_tail_no_transport', 'ai.followup.reminder_no_transport',
    'ai.bridge.mentions_label', 'wecom.task.mention_relay', 'wecom.task.forwarded_chat',
  ].includes(key) || block === 'group_task' || key === 'xpi.replay.prompt') return null;

  const patch: Partial<CustomizationScenario> = {};
  const add = (value: Partial<CustomizationScenario>) => Object.assign(patch, value);
  if (block === 'routing_shell') add({ cliId: 'codex', envelopeMode: 'inline' });
  if (block === 'routing_system') add({ cliId: 'claude-code', envelopeMode: 'auto' });
  if (key.endsWith('_system')) add({ cliId: 'claude-code', envelopeMode: 'auto' });
  if (key.endsWith('_shell')) add({ cliId: 'codex', envelopeMode: 'inline' });
  if (key.includes('_transcript') || key === 'wecom.task.delivery_auto') add({ replyDelivery: 'transcript' });
  if (['ai.routing.intro', 'ai.shell.intro', 'ai.shell.when_to_send', 'ai.whiteboard.block_tail_send', 'ai.whiteboard.hint_send_shell', 'ai.whiteboard.hint_send_system', 'wecom.task.delivery_self_send'].includes(key)) add({ replyDelivery: 'send' });
  if (key === 'ai.followup.reminder_hook') add({ cliId: 'claude-code', envelopeMode: 'auto', replyDelivery: 'send' });
  if (key === 'ai.followup.reminder') add({ envelopeMode: 'inline', replyDelivery: 'send', noVisibleOutputHint: false });
  if (key === 'ai.followup.attention_unsupported') add({ attentionSend: false, replyDelivery: 'send' });
  if (key.includes('human_blocker')) add({ attentionSend: true });
  if (block === 'whiteboard_block' || block === 'whiteboard_hints') add({ whiteboard: true });
  if (block === 'attachments') add({ attachments: true });
  if (block === 'summary_memory') add({ summaryMemory: true });
  if (key === 'ai.chat_context.policy') add({ chatContext: true });
  if (block === 'credentials') add({ triggerUserAuth: true });
  if (['ai.credentials.on_auth_failure', 'ai.credentials.on_auth_link', 'ai.credentials.on_missing_scope'].includes(key)) add({ larkTool: false });
  if (key === 'ai.routing.workflow_hint') add({ workflowHint: true });
  if (key.includes('no_visible_output') || key === 'ai.followup.reminder_no_resend') add({ noVisibleOutputHint: true, replyDelivery: 'send' });
  if (key === 'ai.followup.reminder_no_resend') add({ envelopeMode: 'inline' });
  if (key.includes('xpi_as_hint')) add({ crossPrincipalInterruption: true });
  if (block === 'available_bots' || block === 'identity') add({ chatMode: 'group-multi-bot' });
  if (key === 'ai.identity.short_routing') add({ cliId: 'codex', envelopeMode: 'inline' });
  if (key === 'ai.identity.mention_must') add({ cliId: 'claude-code' });
  if (key === 'ai.cursor.sender_note') add({ cliId: 'cursor', chatMode: 'group-multi-bot' });
  if (key === 'ai.bridge.attachments_label') add({ replyDelivery: 'transcript', chatMode: 'dm-solo', attachments: true });
  if (key === 'wecom.task.channel_private') add({ chatMode: 'dm-solo' });
  if (key === 'wecom.task.channel_group') add({ chatMode: 'group-solo' });
  if (key === 'wecom.task.mention_peers') add({ chatMode: 'group-multi-bot' });
  if (key === 'wecom.task.attachments') add({ attachments: true });
  if (key.startsWith('ai.send.')) add({ replyDelivery: 'send', sendKind: key.endsWith('_hint') ? 'final' : key.endsWith('_auxiliary') ? 'auxiliary' : 'progress', unifiedReply: key.endsWith('_unified') });
  // These Shell transcript branches exist only without a native skill channel.
  if (key === 'ai.shell.send_without_skill_transcript' || key === 'ai.routing.human_blocker_transcript_finish') add({ cliId: 'hermes', envelopeMode: 'inline' });
  // A jump exists to make the fragment active; zero-injection suppresses every
  // framework fragment, so reset it unless the fragment is an event-only row
  // (those return null above). This keeps the applied scenario self-consistent.
  if (!Object.keys(patch).length) return null;
  patch.promptInjection = 'default';
  return patch;
}

function scenarioCliLabel(id: string, label: string): string {
  if (id === 'claude-code') return 'Claude Code';
  if (id === 'traex') return 'TraeX';
  return label;
}

const FEATURE_LABELS: Array<{ key: keyof Pick<CustomizationScenario,
  'attentionSend' | 'triggerUserAuth' | 'larkTool' | 'whiteboard' | 'chatContext' | 'attachments'
  | 'summaryMemory' | 'workflowHint' | 'noVisibleOutputHint' | 'crossPrincipalInterruption' | 'personalSubstitute'>; label: string }> = [
  { key: 'attentionSend', label: '--attention 举手' },
  { key: 'triggerUserAuth', label: '按触发人鉴权' },
  { key: 'larkTool', label: '托管 lark-cli 工具' },
  { key: 'whiteboard', label: '绑定白板' },
  { key: 'chatContext', label: '群名 / 群描述' },
  { key: 'attachments', label: '本轮含附件' },
  { key: 'summaryMemory', label: '/summary 记忆' },
  { key: 'workflowHint', label: 'Workflow 提示' },
  { key: 'noVisibleOutputHint', label: '无可见输出防重发' },
  { key: 'crossPrincipalInterruption', label: '跨主体 XPI' },
  { key: 'personalSubstitute', label: '个人替身触发回合（含 customPrompt）' },
];

export function CustomizationScenarioSelector(props: {
  value: CustomizationScenario;
  onChange: (next: CustomizationScenario) => void;
  stage: PromptStage;
  scope: 'feishu' | 'wecom';
  bots: CustomizationBotOption[];
  selectedBot: string;
  onBot: (bot: CustomizationBotOption) => void;
  pathSummary?: string;
  loading?: boolean;
}) {
  const { value } = props;
  const update = <K extends keyof CustomizationScenario>(key: K, next: CustomizationScenario[K]) => props.onChange({
    ...value,
    [key]: next,
    ...(key === 'personalSubstitute' && next === true ? { replyDelivery: 'transcript' as const } : {}),
  });
  const optionalCount = FEATURE_LABELS.filter(feature => value[feature.key]).length + (value.envelopeMode === 'inline' ? 1 : 0);
  return (
    <div className="cz-scenario" data-testid="customization-scenario">
      <div className="cz-scenario-title"><b>按 Bot / 运行场景预览</b><span>选择某个本机 Bot，或组合 CLI 与聊天场景，仅用于筛选当前会注入的提示词并实时预览最终效果（不改动任何 Bot 配置）。</span></div>
      {props.scope === 'feishu' ? <div className="cz-bot-primary">
        <div><b>按本机 Bot 查看</b><span>自动代入它的真实 CLI、回复模式、鉴权等配置</span></div>
        <select aria-label="按本机 Bot 查看" value={props.selectedBot} onChange={e => {
          const bot = props.bots.find(item => item.larkAppId === e.target.value);
          if (bot) props.onBot(bot);
        }}>
          <option value="">选择本机 Bot…</option>
          {props.bots.map(bot => <option key={bot.larkAppId} value={bot.larkAppId}>{bot.displayName || bot.botName || bot.larkAppId} · {bot.cliId ?? 'unknown'}</option>)}
        </select>
      </div> : null}
      <div className="cz-scenario-grid">
        <label>目标 CLI
          <select aria-label="目标 CLI" value={value.cliId} onChange={e => update('cliId', e.target.value)}>
            {!CLI_OPTIONS.some(option => option.id === value.cliId) ? <option value={value.cliId}>{value.cliId}</option> : null}
            {CLI_OPTIONS.map(option => <option key={option.id} value={option.id}>{scenarioCliLabel(option.id, option.label)} · {option.id}</option>)}
          </select>
        </label>
        <label>回复模式
          <select aria-label="回复模式" value={value.replyDelivery} onChange={e => update('replyDelivery', e.target.value as 'send' | 'transcript')}>
            <option value="send">标准 botmux send</option><option value="transcript">自动转发最终回复</option>
          </select>
        </label>
        <label>聊天场景
          <select aria-label="聊天场景" value={value.chatMode} onChange={e => update('chatMode', e.target.value as PreviewChatMode)}>
            <option value="group-multi-bot">群聊 · 多 Bot</option><option value="group-solo">群聊 · 单 Bot</option><option value="dm-solo">私聊</option>
          </select>
        </label>
      </div>
      <details className="cz-feature-details">
        <summary>更多场景条件（可选）{optionalCount ? ` · 已选 ${optionalCount}` : ''}</summary>
        <div className="cz-feature-grid">
          {FEATURE_LABELS.filter(feature => props.scope === 'feishu' || feature.key !== 'personalSubstitute').map(feature => <label key={feature.key} className="cz-feature-check">
            <input type="checkbox" checked={value[feature.key]} onChange={e => update(feature.key, e.target.checked)} />
            <span>{feature.label}</span>
          </label>)}
          <label className="cz-feature-check">
            <input type="checkbox" checked={value.envelopeMode === 'inline'} onChange={e => update('envelopeMode', e.target.checked ? 'inline' : 'auto')} />
            <span>模拟 Hook 降级为 PTY 内联</span>
          </label>
        </div>
        <div className="cz-feature-selects">
          <label>Prompt 注入
            <select value={value.promptInjection} onChange={e => update('promptInjection', e.target.value as 'default' | 'none')}>
              <option value="default">默认注入</option><option value="none">零注入（抑制核心会话提示）</option>
            </select>
          </label>
          {props.stage === 'send' ? <>
            <label>send 类型
              <select value={value.sendKind} onChange={e => update('sendKind', e.target.value as CustomizationScenario['sendKind'])}>
                <option value="final">final 最终答复</option><option value="progress">progress 进度</option><option value="auxiliary">auxiliary 补充</option>
              </select>
            </label>
            <label className="cz-feature-check"><input type="checkbox" checked={value.unifiedReply} onChange={e => update('unifiedReply', e.target.checked)} />统一回复卡片</label>
          </> : null}
        </div>
      </details>
      <div className="cz-path-summary"><b>真实注入路径</b><span>{props.pathSummary ?? '正在按生产拼装器计算…'}</span>{props.loading ? <i>更新中…</i> : null}</div>
      {value.promptInjection === 'none' ? <div className="cz-zero-banner">{zeroInjectionPreviewNotice(props.stage, props.scope)}</div> : null}
      <div className="cz-scenario-note">{value.envelopeMode === 'inline'
        ? '正在模拟 Hook 不可用时的 PTY 内联降级；取消勾选即恢复按 CLI 能力自动展示。'
        : 'Hook / PTY 内联按 CLI 能力自动展示；真实会话仍按 Hook 安装、后端与沙盒条件安全降级。'}</div>
    </div>
  );
}
