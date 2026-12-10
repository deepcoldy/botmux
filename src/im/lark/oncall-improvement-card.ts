import { currentBotCliFailureMessages, isCurrentBotCliFailure } from '../../services/oncall-improvement/cli-diagnostics.js';
import { basename, dirname } from 'node:path';
import { chatAppLink, threadAppLink } from './lark-hosts.js';
import type { EvidenceRef, ImprovementProposal } from '../../services/oncall-improvement/store.js';

export const ONCALL_IMPROVEMENT_PAIR_ACTION = 'oncall_improvement_pair';
export const ONCALL_IMPROVEMENT_ACTION = 'oncall_improvement_decision';

function markdown(text: string): string {
  return text.replace(/[&<>]/g, char => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;' }[char]!))
    .replace(/[\\`*_{}\[\]()#+.!|~-]/g, '\\$&');
}

export function improvementEvidenceLink(ref: EvidenceRef): string | undefined {
  if (!ref.chatId || !/^oc_[\w-]+$/.test(ref.chatId)) return undefined;
  return ref.threadId && /^omt_[\w-]+$/.test(ref.threadId) ? threadAppLink(ref.chatId, ref.threadId) : chatAppLink(ref.chatId);
}

const droppedReasons: Record<string, [zh: string, en: string]> = {
  unsafe_analyzer_edit: ['含有危险指令（如绕过审批、外发凭据、注入话术）', 'contained a dangerous instruction'],
  skill_frontmatter_changed: ['改动了 Skill 开头的元信息', 'changed the Skill metadata header'],
  proposal_too_large: ['内容超出大小上限', 'was too large'],
  invalid_analyzer_edit_target: ['目标文件不在本次复盘范围内', 'targeted a file outside this review'],
  invalid_analyzer_edit_shape: ['缺少正文、理由或证据', 'missed its text, rationale or evidence'],
  invalid_analyzer_edit_sensitive: ['理由里疑似含有密钥', 'had a secret-like rationale'],
  invalid_analyzer_edit_hidden_characters: ['含有不可见字符', 'contained invisible characters'],
  invalid_analyzer_edit_evidence: ['引用的证据都无效', 'cited no valid evidence'],
  invalid_analyzer_edit_context_only: ['只引用了旧记录', 'cited only earlier context'],
  invalid_inject_mode: ['角色注入频率无效', 'specified an invalid role injection frequency'],
};

/** One line per dropped edit: which file and why, so a partial proposal is not mistaken for the whole answer. */
export function droppedEditsSummary(dropped: ImprovementProposal['dropped'], english: boolean): string | undefined {
  if (!dropped?.length) return undefined;
  const lines = dropped.map(item => {
    const why = droppedReasons[item.reason]?.[english ? 1 : 0] ?? item.reason;
    return english ? `${item.targetId}: ${why}` : `${item.targetId}：${why}`;
  });
  return (english ? `${dropped.length} more proposed change(s) failed a check and were left out:\n`
    : `另有 ${dropped.length} 条建议没通过检查，已丢弃：\n`) + lines.join('\n');
}

export function buildOncallImprovementCard(proposal: ImprovementProposal, english: boolean, dashboardUrl?: string): string {
  const v = proposal.coverage;
  const refs = new Map(proposal.evidence.map(ref => [ref.id, ref]));
  const items = proposal.edits.map(edit => {
    const label = edit.target.kind === 'role' ? (english ? 'Default role' : '默认角色') : basename(dirname(edit.target.path)) + '/SKILL.md';
    const references = edit.evidenceIds.map(id => {
      const ref = refs.get(id);
      const link = ref && improvementEvidenceLink(ref);
      const locator = ref?.messageId ?? (ref?.sessionId ? `${ref.sessionId} · #${(ref.turnIndex ?? 0) + 1}` : id);
      return link ? `[${markdown(locator)}](${link})` : markdown(locator);
    });
    const diff = edit.diff.slice(0, 260);
    return `**${markdown(label)}**\n${markdown(edit.rationale.slice(0, 250))}\n${references.join(' · ')}\n${markdown(diff)}${edit.diff.length > diff.length ? '…' : ''}`;
  });
  const state = proposal.state;
  const stateLabel = state === 'applied' ? (english ? 'Changes applied' : '改动已应用')
    : state === 'rejected' ? (english ? 'Proposal rejected' : '提案已忽略')
    : state === 'conflict' ? (english ? 'Files changed. Review the Dashboard.' : '文件存在冲突，请在 Dashboard 查看。')
    : state === 'rolled_back' ? (english ? 'Changes rolled back' : '改动已回滚')
    : (english ? 'Proposal closed. Review the Dashboard.' : '提案已关闭，请在 Dashboard 查看。');
  const buttons = state === 'pending' ? [{
    tag: 'action',
    actions: (['approve', 'reject'] as const).map(decision => ({
      tag: 'button', type: decision === 'approve' ? 'primary' : 'default',
      text: { tag: 'plain_text', content: decision === 'approve' ? (english ? 'Approve all' : '应用全部') : (english ? 'Reject' : '忽略') },
      value: { action: ONCALL_IMPROVEMENT_ACTION, decision, proposalId: proposal.id, version: proposal.version, nonce: proposal.nonce },
    })),
  }] : [];
  return JSON.stringify({
    config: { wide_screen_mode: true },
    header: { template: 'blue', title: { tag: 'plain_text', content: english ? 'Oncall improvement proposal' : 'Oncall 自我改进提案' } },
    elements: [
      { tag: 'markdown', content: english
        ? `Chats read ${v.chatsRead} · gaps ${v.chatsSkipped.length} · sessions ${v.sessionsRead} · unavailable ${v.sessionsSkipped}${v.truncated ? ' · scan capped' : ''}.`
        : `已读群 ${v.chatsRead} 个 · 读取缺口 ${v.chatsSkipped.length} 处 · 已读会话 ${v.sessionsRead} 个 · 不可读 ${v.sessionsSkipped} 个${v.truncated ? ' · 已达扫描上限' : ''}。` },
      ...items.map(content => ({ tag: 'markdown', content })),
      ...(droppedEditsSummary(proposal.dropped, english)
        ? [{ tag: 'div', text: { tag: 'plain_text', content: droppedEditsSummary(proposal.dropped, english)! } }] : []),
      { tag: 'div', text: { tag: 'plain_text', content: english
        ? `${proposal.edits.length} change(s). Full diff and rollback in Bot Defaults.`
        : `共 ${proposal.edits.length} 项改动。可在 Bot 配置页查看完整差异并回滚。` } },
      ...(dashboardUrl ? [{ tag: 'action', actions: [{
        tag: 'button', type: 'default', url: dashboardUrl,
        text: { tag: 'plain_text', content: english ? 'View full diff' : '查看完整差异' },
      }] }] : []),
      ...buttons,
      ...(state === 'pending' ? [] : [{ tag: 'div', text: { tag: 'plain_text', content: stateLabel } }]),
    ],
  });
}

const failureReasons: Record<string, [zh: string, en: string]> = {
  analyzer_timeout: [
    '分析器在 10 分钟内未完成本批复盘（analyzer_timeout）。',
    'The analyzer did not finish this batch within 10 minutes (analyzer_timeout).',
  ],
  isolated_cli_unsupported: [
    '当前 Bot 的配置不支持所选的隔离 CLI 分析器。',
    'This Bot’s configuration does not support the selected isolated CLI analyzer.'],
  analyzer_network_policy_unsupported: [
    '当前 Bot 的网络策略不支持此分析器。', 'This analyzer cannot run under the Bot’s network policy.'],
  isolated_cli_no_tool_mode_unverified: [
    '本机这个 CLI 版本没有隔离模式需要的「无工具」参数。',
    'This CLI version lacks the no-tools flags isolated mode needs.'],
  isolated_cli_login_required: [
    '隔离模式读不到可用的 CLI 登录凭据。',
    'Isolated mode could not find a usable CLI login.'],
  isolated_cli_unavailable: [
    '本机找不到隔离模式需要的 CLI 或 bwrap。',
    'The CLI or bwrap needed by isolated mode is not available on this machine.'],
  isolated_cli_failed: ['隔离 CLI 执行异常退出。', 'The isolated CLI exited unexpectedly.'],
  isolated_cli_file_unsupported: ['CLI 凭据文件格式不受支持或超出大小限制。', 'The CLI credential file is unsupported or too large.'],
};

/** Explain a manual run's outcome or help recover a scheduled isolated failure. */
export function buildOncallImprovementFailureCard(
  error: string, english: boolean, dashboardUrl?: string, mode: 'scheduled' | 'manual' = 'scheduled',
): string {
  const messages = isCurrentBotCliFailure(error) ? currentBotCliFailureMessages[error] : failureReasons[error];
  const reason = messages?.[english ? 1 : 0];
  const manual = mode === 'manual';
  const body = manual
    ? reason ?? (english ? `The review could not finish (error code: ${error}).` : `本次复盘未能完成（错误码：${error}）。`)
    : english
      ? `${reason ?? `Error: ${error}`}\n\nOpen Advanced settings in the Dashboard to check the isolated analyzer or choose OpenAI-compatible HTTP.`
      : `${reason ?? `错误：${error}`}\n\n可在 Dashboard 的高级设置中检查隔离分析器，或选择 OpenAI-compatible HTTP。`;
  const title = manual ? (english ? 'Oncall review failed' : 'Oncall 复盘失败')
    : (english ? 'Oncall self-improvement did not run' : 'Oncall 自我改进没跑成');
  const linkText = manual ? (english ? 'View progress' : '看进展') : (english ? 'Open settings' : '去设置');
  return JSON.stringify({
    config: { wide_screen_mode: true },
    header: { template: 'orange', title: { tag: 'plain_text', content: title } },
    elements: [
      { tag: 'markdown', content: body },
      ...(dashboardUrl ? [{ tag: 'action', actions: [{
        tag: 'button', type: 'primary', url: dashboardUrl,
        text: { tag: 'plain_text', content: linkText },
      }] }] : []),
    ],
  });
}

/** Sent once when a manual run starts. */
export function buildOncallImprovementStartedCard(english: boolean, dashboardUrl?: string): string {
  return JSON.stringify({
    config: { wide_screen_mode: true },
    header: { template: 'blue', title: { tag: 'plain_text', content: english ? 'Oncall review started' : 'Oncall 复盘开始了' } },
    elements: [
      { tag: 'markdown', content: english
        ? 'It usually takes a few minutes. You’ll get an approval card here if the review proposes changes, or a failure card if the review fails. The Dashboard shows the result.'
        : '一般要几分钟。有建议时会在这里发审批卡，失败时会告知原因。可在 Dashboard 查看结果。' },
      ...(dashboardUrl ? [{ tag: 'action', actions: [{ tag: 'button', type: 'default', url: dashboardUrl,
        text: { tag: 'plain_text', content: english ? 'View progress' : '看进展' } }] }] : []),
    ],
  });
}
