import { basename, dirname } from 'node:path';
import { chatAppLink, threadAppLink } from './lark-hosts.js';
import type { EvidenceRef, ImprovementProposal } from '../../services/oncall-improvement/store.js';

export const ONCALL_IMPROVEMENT_PAIR_ACTION = 'oncall_improvement_pair';
export const ONCALL_IMPROVEMENT_ACTION = 'oncall_improvement_decision';
export const ONCALL_IMPROVEMENT_SWITCH_ACTION = 'oncall_improvement_switch_bot_cli';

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

const isolatedFailureReasons: Record<string, [zh: string, en: string]> = {
  isolated_cli_unsupported: [
    '这个 Bot 的配置不在隔离模式的支持范围内（比如用了独立 Codex 登录、包装脚本、实例池，或者不是 Linux 上的 Codex / Claude Code）。',
    'This bot\'s setup is outside what isolated mode supports (for example a private Codex login, a wrapper, an instance pool, or not Codex / Claude Code on Linux).'],
  isolated_cli_native_required: [
    'CLI 程序是一个脚本（比如 todex 的包装脚本），隔离模式只接受官方原生二进制。',
    'The CLI executable is a script (such as a todex wrapper); isolated mode only accepts the official native binary.'],
  isolated_cli_no_tool_mode_unverified: [
    '本机这个 CLI 版本没有隔离模式需要的「无工具」参数。',
    'This CLI version lacks the no-tools flags isolated mode needs.'],
  isolated_cli_login_required: [
    '隔离模式读不到可用的 CLI 登录凭据。',
    'Isolated mode could not find a usable CLI login.'],
  isolated_cli_unavailable: [
    '本机找不到隔离模式需要的 CLI 或 bwrap。',
    'The CLI or bwrap needed by isolated mode is not available on this machine.'],
};

/** DM sent when the strict isolated analyzer cannot run for this bot: says
 *  why in plain words and offers a one-click switch to the bot's own CLI. */
export function buildOncallImprovementSwitchCard(error: string, english: boolean, dashboardUrl?: string): string {
  const reason = isolatedFailureReasons[error]?.[english ? 1 : 0] ?? (english ? `Error: ${error}` : `错误：${error}`);
  const body = english
    ? `**Why:** ${reason}\n\nYou can switch to **Review with CLI**: the review runs on this bot's own CLI and settings (proxy, model, login included). Proposed changes still come to you as an approval card first.`
    : `**原因：**${reason}\n\n可以改用 **「用 CLI 复盘」**：直接用这个 Bot 平时的 CLI 和配置（代理、模型、登录都照旧）来复盘。生成的修改建议照样先发审批卡给你确认。`;
  return JSON.stringify({
    config: { wide_screen_mode: true },
    header: { template: 'orange', title: { tag: 'plain_text', content: english ? 'Oncall self-improvement did not run' : 'Oncall 自我改进没跑成' } },
    elements: [
      { tag: 'markdown', content: body },
      { tag: 'action', actions: [
        { tag: 'button', type: 'primary', text: { tag: 'plain_text', content: english ? 'Switch and run again' : '改用 CLI 复盘并重跑' },
          value: { action: ONCALL_IMPROVEMENT_SWITCH_ACTION } },
        ...(dashboardUrl ? [{ tag: 'button', type: 'default', url: dashboardUrl,
          text: { tag: 'plain_text', content: english ? 'Open settings' : '打开设置' } }] : []),
      ] },
    ],
  });
}

/** Sent once when a manual run starts; the approval card follows separately when it finishes. */
export function buildOncallImprovementStartedCard(english: boolean, dashboardUrl?: string): string {
  return JSON.stringify({
    config: { wide_screen_mode: true },
    header: { template: 'blue', title: { tag: 'plain_text', content: english ? 'Oncall review started' : 'Oncall 复盘开始了' } },
    elements: [
      { tag: 'markdown', content: english
        ? 'It usually takes a few minutes. The approval card arrives here when it finishes.'
        : '一般要几分钟，跑完审批卡会发到这里。' },
      ...(dashboardUrl ? [{ tag: 'action', actions: [{ tag: 'button', type: 'default', url: dashboardUrl,
        text: { tag: 'plain_text', content: english ? 'View progress' : '看进展' } }] }] : []),
    ],
  });
}
