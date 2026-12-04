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
