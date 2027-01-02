import { currentBotCliFailureMessages, isCurrentBotCliFailure } from '../../services/oncall-improvement/cli-diagnostics.js';
import { basename, dirname } from 'node:path';
import { chatAppLink, threadAppLink } from './lark-hosts.js';
import { improvementCoverageGapReason } from '../../services/oncall-improvement/coverage.js';
import type { EvidenceRef, ImprovementCoverage, ImprovementProposal } from '../../services/oncall-improvement/store.js';

import type { SkillPublication } from '../../services/oncall-improvement/skill-source.js';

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
  invalid_analyzer_wiki_note_shape: ['Wiki 笔记缺少必填字段或格式无效', 'had an invalid wiki note shape'],
  invalid_analyzer_wiki_note_kind: ['Wiki 笔记类型不在允许列表内', 'used an unsupported wiki note kind'],
  invalid_analyzer_wiki_note_confidence: ['Wiki 笔记置信度无效', 'used an invalid wiki note confidence'],
  invalid_analyzer_wiki_note_too_long: ['Wiki 笔记正文超出 40 行上限', 'exceeded the 40-line wiki note limit'],
  invalid_analyzer_wiki_note_hidden_characters: ['Wiki 笔记含有控制或不可见字符', 'contained hidden characters in a wiki note'],
  invalid_analyzer_wiki_note_evidence: ['Wiki 笔记引用的证据无效', 'cited invalid evidence in a wiki note'],
  invalid_analyzer_wiki_note_context_only: ['Wiki 笔记只引用了旧记录', 'cited only earlier context in a wiki note'],
  invalid_analyzer_wiki_note_sensitive: ['Wiki 笔记疑似含有凭据或原始飞书 ID', 'contained a secret or raw Feishu ID in a wiki note'],
  unsafe_analyzer_wiki_note: ['Wiki 笔记含有危险指令或外发凭据', 'contained an unsafe instruction in a wiki note'],
  too_many_wiki_notes: ['Wiki 笔记数量超出单次上限', 'exceeded the wiki note count limit'],
  duplicate_fact: ['与已有 Wiki 事实完全重复，已跳过', 'duplicated an existing wiki fact'],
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
  const state = proposal.state;
  const wikiInbox = proposal.wikiInbox;
  const noteCount = proposal.wikiNotes?.length ?? 0;
  // Approved/terminal cards only show edits that were actually selected for
  // applying; a Wiki-only approval stores selected: [] and leaves role/skill
  // files untouched.
  const selectionScoped = state === 'approved' || state === 'applied'
    || state === 'applying' || state === 'rolled_back';
  const selectedIds = proposal.selected;
  const appliedEdits = selectionScoped && selectedIds
    ? proposal.edits.filter(edit => selectedIds.includes(edit.targetId))
    : proposal.edits;
  const unappliedEditCount = proposal.edits.length - appliedEdits.length;
  const evidenceLocator = (ref: EvidenceRef | undefined, fallback: string): string => {
    if (ref?.messageId) return ref.messageId;
    if (!ref?.sessionId) return fallback;
    return ref.turnIndex === undefined ? ref.sessionId : `${ref.sessionId} · #${ref.turnIndex + 1}`;
  };
  const items = appliedEdits.map(edit => {
    const label = edit.target.kind === 'role' ? (english ? 'Default role' : '默认角色') : basename(dirname(edit.target.path)) + '/SKILL.md';
    const references = edit.evidenceIds.map(id => {
      const ref = refs.get(id);
      const link = ref && improvementEvidenceLink(ref);
      const locator = evidenceLocator(ref, id);
      return link ? `[${markdown(locator)}](${link})` : markdown(locator);
    });
    const diff = edit.diff.slice(0, 260);
    return `**${markdown(label)}**\n${markdown(edit.rationale.slice(0, 250))}\n${references.join(' · ')}\n${markdown(diff)}${edit.diff.length > diff.length ? '…' : ''}`;
  });
  const noteItems = (proposal.wikiNotes ?? []).map(note => {
    const label = english ? `Wiki inbox · ${note.kind}` : `Wiki 收件箱 · ${note.kind}`;
    const references = note.evidenceIds.map(id => {
      const ref = refs.get(id);
      const link = ref && improvementEvidenceLink(ref);
      const locator = evidenceLocator(ref, id);
      return link ? `[${markdown(locator)}](${link})` : markdown(locator);
    });
    const preview = note.body.slice(0, 220);
    return `**${markdown(label)} · ${markdown(note.entity)}**\n${markdown(note.title)}\n${references.join(' · ')}\n${markdown(preview)}${note.body.length > preview.length ? '…' : ''}`;
  });
  const wikiInboxStatusLine = wikiInbox
    ? (english
        ? `Wiki inbox: ${wikiInbox.status === 'pending' ? 'writing' : wikiInbox.status} (${wikiInbox.notes.length} note(s))${wikiInbox.error ? ` · ${wikiInbox.error}` : ''}`
        : `Wiki 收件箱：${wikiInbox.status === 'pending' ? '写入中' : wikiInbox.status}（${wikiInbox.notes.length} 条笔记）${wikiInbox.error ? ` · ${wikiInbox.error}` : ''}`)
    : undefined;
  const wikiOnly = noteCount > 0 && proposal.edits.length === 0;
  const wikiStatus = wikiInbox?.status;
  const wikiNotesWritten = wikiInbox?.notes.length ?? 0;
  // pending / missing inbox means the wiki write is still waiting (e.g. lock or
  // authority confirmation), not that it failed or was skipped.
  const wikiOutcome: 'none' | 'not_included' | 'applied' | 'partial' | 'pending' | 'duplicate' | 'not_written' =
    noteCount === 0 ? 'none'
      : proposal.includeWikiNotes !== true ? 'not_included'
      : wikiStatus === 'applied' ? 'applied'
      : wikiStatus === 'partial' ? 'partial'
      : wikiStatus === 'skipped' && wikiInbox?.error === 'duplicate_fact' ? 'duplicate'
      : wikiStatus === 'skipped' || wikiStatus === 'failed' ? 'not_written'
      : 'pending';
  const appliedHeadline = (() => {
    if (proposal.edits.length === 0 && noteCount > 0) {
      if (wikiOutcome === 'applied') return english ? 'Wiki notes applied' : 'Wiki 笔记已应用';
      if (wikiOutcome === 'partial') return english ? `Wiki notes partially applied (${wikiNotesWritten}/${noteCount})` : `Wiki 笔记部分写入（${wikiNotesWritten}/${noteCount} 条）`;
      if (wikiOutcome === 'duplicate') return english ? 'Wiki notes already exist; nothing new written' : 'Wiki 笔记已存在，未重复写入';
      if (wikiOutcome === 'pending') return english ? 'Writing wiki notes…' : '正在写入 Wiki 笔记…';
      return english ? 'Wiki notes not written' : 'Wiki 笔记未写入';
    }
    if (appliedEdits.length === 0 && noteCount > 0) {
      if (wikiOutcome === 'applied') return english ? 'Wiki notes applied only (edits not applied)' : '仅应用了 Wiki 笔记（改动未应用）';
      if (wikiOutcome === 'partial') return english ? `Wiki notes partially applied only (${wikiNotesWritten}/${noteCount}; edits not applied)` : `仅部分写入 Wiki 笔记（${wikiNotesWritten}/${noteCount} 条，改动未应用）`;
      if (wikiOutcome === 'duplicate') return english ? 'Wiki notes already exist (edits not applied)' : 'Wiki 笔记已存在（改动未应用）';
      if (wikiOutcome === 'pending') return english ? 'Writing wiki notes (edits not applied)…' : '正在写入 Wiki 笔记（改动未应用）…';
      return english ? 'Edits not applied; wiki notes not written' : '改动未应用，Wiki 笔记未写入';
    }
    if (appliedEdits.length > 0 && noteCount > 0) {
      if (wikiOutcome === 'applied') return english ? 'Changes and wiki notes applied' : '改动和 Wiki 笔记已应用';
      if (wikiOutcome === 'partial') return english ? `Changes applied; wiki notes partially applied (${wikiNotesWritten}/${noteCount})` : `改动已应用，Wiki 笔记部分写入（${wikiNotesWritten}/${noteCount} 条）`;
      if (wikiOutcome === 'duplicate') return english ? 'Changes applied; wiki notes already exist' : '改动已应用，Wiki 笔记已存在';
      if (wikiOutcome === 'pending') return english ? 'Changes applied; writing wiki notes…' : '改动已应用，正在写入 Wiki 笔记…';
      return english ? 'Changes applied (wiki notes not written)' : '改动已应用（Wiki 笔记未写入）';
    }
    return english ? 'Changes applied' : '改动已应用';
  })();
  const stateLabel = state === 'applied' ? appliedHeadline
    : state === 'approved' ? (english ? 'Approved; waiting to apply' : '已批准，等待应用')
    : state === 'applying' ? (english ? 'Applying…' : '正在应用…')
    : state === 'rolling_back' ? (english ? 'Rolling back…' : '正在回滚…')
    : state === 'rejected' ? (english ? 'Proposal rejected' : '提案已忽略')
    : state === 'conflict' ? (english ? 'Files changed. Review the Dashboard.' : '文件存在冲突，请在 Dashboard 查看。')
    : state === 'rolled_back'
      ? (wikiInbox?.notes.length
          ? (english ? 'Role/skill changes rolled back (Wiki inbox/ notes were retained)' : '角色/技能改动已回滚（Wiki inbox/ 笔记不会自动删除）')
          : (english ? 'Changes rolled back' : '改动已回滚'))
    : (english ? 'Proposal closed. Review the Dashboard.' : '提案已关闭，请在 Dashboard 查看。');
  const approveText = noteCount > 0
    ? (english ? 'Approve edits only' : '仅应用改动')
    : (english ? 'Approve all' : '应用全部');
  const decisionButton = (type: 'primary' | 'default', content: string,
    decision: 'approve' | 'reject', includeWikiNotes?: true, selected?: string[]) => ({
    tag: 'button', type,
    text: { tag: 'plain_text', content },
    value: { action: ONCALL_IMPROVEMENT_ACTION, decision, ...(includeWikiNotes ? { includeWikiNotes: true } : {}),
      ...(selected !== undefined ? { selected } : {}),
      proposalId: proposal.id, version: proposal.version, nonce: proposal.nonce },
  });
  const decisionButtons = state === 'pending' ? [
    ...(wikiOnly
      ? [decisionButton('primary', english ? 'Apply wiki notes' : '应用 Wiki 笔记', 'approve', true)]
      : [decisionButton('primary', approveText, 'approve'),
        ...(noteCount > 0 ? [
          decisionButton('default', english ? 'Approve wiki notes only' : '仅应用 Wiki 笔记', 'approve', true, []),
          decisionButton('default', english ? 'Approve edits + wiki notes' : '应用改动和 Wiki 笔记', 'approve', true),
        ] : [])]),
    decisionButton('default', english ? 'Reject' : '忽略', 'reject'),
  ] : [];
  const buttons = decisionButtons.length ? [{ tag: 'action', actions: decisionButtons }] : [];
  return JSON.stringify({
    config: { wide_screen_mode: true },
    header: { template: 'blue', title: { tag: 'plain_text', content: english ? 'Oncall improvement proposal' : 'Oncall 自我改进提案' } },
    elements: [
      { tag: 'markdown', content: english
        ? `Chats read ${v.chatsRead} · gaps ${v.chatsSkipped.length} · sessions ${v.sessionsRead} · unavailable ${v.sessionsSkipped}${v.truncated ? ' · scan capped' : ''}.`
        : `已读群 ${v.chatsRead} 个 · 读取缺口 ${v.chatsSkipped.length} 处 · 已读会话 ${v.sessionsRead} 个 · 不可读 ${v.sessionsSkipped} 个${v.truncated ? ' · 已达扫描上限' : ''}。` },
      ...items.map(content => ({ tag: 'markdown', content })),
      ...noteItems.map(content => ({ tag: 'markdown', content })),
      ...(droppedEditsSummary(proposal.dropped, english)
        ? [{ tag: 'div', text: { tag: 'plain_text', content: droppedEditsSummary(proposal.dropped, english)! } }] : []),
      { tag: 'div', text: { tag: 'plain_text', content: noteCount > 0
        ? (english
            ? `${appliedEdits.length} change(s) and ${noteCount} wiki inbox note(s).${unappliedEditCount > 0 ? ` ${unappliedEditCount} change(s) were not applied.` : ''} This card shows summary previews only; view the full Markdown in Dashboard (Bot Defaults). Wiki inbox/ notes are not deleted automatically on rollback.`
            : `共 ${appliedEdits.length} 项改动、${noteCount} 条 Wiki 收件箱笔记。${unappliedEditCount > 0 ? `另有 ${unappliedEditCount} 项改动未应用。` : ''}飞书卡片仅显示摘要预览，完整 Markdown 可在 Dashboard（Bot 配置页）查看。Wiki inbox/ 笔记不会随回滚自动删除。`)
        : (english
            ? `${appliedEdits.length} change(s).${unappliedEditCount > 0 ? ` ${unappliedEditCount} change(s) were not applied.` : ''} Full diff and rollback in Bot Defaults.`
            : `共 ${appliedEdits.length} 项改动。${unappliedEditCount > 0 ? `另有 ${unappliedEditCount} 项改动未应用。` : ''}可在 Bot 配置页查看完整差异并回滚。`) } },
      ...(dashboardUrl ? [{ tag: 'action', actions: [{
        tag: 'button', type: 'default', url: dashboardUrl,
        text: { tag: 'plain_text', content: noteCount > 0
          ? (english ? 'View full Markdown & diff' : '查看完整 Markdown 与差异')
          : (english ? 'View full diff' : '查看完整差异') },
      }] }] : []),
      ...buttons,
      ...(wikiInboxStatusLine ? [{ tag: 'div', text: { tag: 'plain_text', content: wikiInboxStatusLine } }] : []),
      ...(proposal.publications ?? []).map(item => ({
        tag: 'div', text: { tag: 'plain_text', content: skillPublicationText(item, english) },
      })),
      ...(state === 'pending' ? [] : [{ tag: 'div', text: { tag: 'plain_text', content: stateLabel } }]),
    ],
  });
}

const failureReasons: Record<string, [zh: string, en: string]> = {
  run_timeout: ['复盘超过本轮运行时限。', 'The review exceeded its run deadline.'],
  run_interrupted: ['复盘中断，恢复时已进入新的运行窗口。', 'The review was interrupted and its run window had closed by the time it resumed.'],
  authority_changed: ['复盘期间配置或读取权限发生变化，本次结果已取消。', 'The review was canceled after its configuration or read permissions changed.'],
  model_request_failed: ['模型请求失败，请检查分析器端点、模型和密钥配置。', 'The model request failed. Check the analyzer endpoint, model, and API key.'],
  model_key_unavailable: ['找不到分析器配置的模型密钥。', 'The configured model API key is unavailable.'],
  invalid_model_response: ['模型返回了无法读取的响应。', 'The model returned an unreadable response.'],
  invalid_analyzer_output: ['分析器返回的复盘结果格式无效。', 'The analyzer returned an invalid review result.'],
  sensitive_target_content: ['复盘目标含疑似密钥或凭据参数，未送交分析器。', 'A review target contained a possible secret or credential and was withheld from the analyzer.'],
  user_authorization_required: ['Owner 的飞书授权缺少读取群历史所需的权限。', 'The owner’s Feishu authorization lacks the permissions required to read group history.'],
  app_permissions_required: ['飞书应用缺少读取权限，或权限尚未随版本发布。', 'The Feishu app lacks read permissions or those permissions have yet to be published.'],
  history_permission_denied: ['飞书拒绝读取群历史，本次没有取得可用于复盘的证据。', 'Feishu denied group history access and no review evidence was available.'],
  no_oncall_groups: ['还没有绑定的 Oncall 群可用于检查历史。请绑定群后再检查权限。', 'No bound Oncall group is available for a history check. Bind a group and check again.'],
  no_expansion_groups: ['主人群列表中没有群符合当前采集范围。请核对主人的群和扩展规则。', 'No group in the owner’s list matches the current scope. Check group membership and filters.'],
  group_history_unavailable: ['没有找到能用当前授权读取历史的群。', 'No group history was readable with the current authorization.'],
  temporarily_unavailable: ['暂时无法检查飞书读取权限，请稍后重试。', 'The Feishu read permission check is temporarily unavailable.'],
  lark_temporarily_unavailable: ['飞书群历史接口暂时不可用或返回了限流。', 'Feishu group history is temporarily unavailable or rate limited.'],
  expansion_include_required: ['扩展群范围缺少包含规则。', 'The additional group scope is missing its include rules.'],
  skill_not_allowed: ['本次配置的 Skill 已不在可复盘范围内。', 'A Skill configured for this review is no longer in scope.'],
  analyzer_unsupported: ['当前复盘分析器配置不受支持。', 'The configured review analyzer is unsupported.'],
  analyzer_input_too_large: ['复盘目标文件超过模型输入预算。', 'The review target exceeds the model input budget.'],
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
    '本机找不到隔离模式需要的 CLI 或系统沙箱。',
    'The CLI or system sandbox needed by isolated mode is not available on this machine.'],
  isolated_cli_failed: ['隔离 CLI 执行异常退出。', 'The isolated CLI exited unexpectedly.'],
  isolated_cli_file_unsupported: ['CLI 凭据文件格式不受支持或超出大小限制。', 'The CLI credential file is unsupported or too large.'],
};

function progressButton(english: boolean, dashboardUrl: string, type: 'primary' | 'default') {
  return { tag: 'action', actions: [{
    tag: 'button', type, url: dashboardUrl,
    text: { tag: 'plain_text', content: english ? 'View progress' : '看进展' },
  }] };
}

export function buildOncallImprovementEmptyCard(coverage: ImprovementCoverage, english: boolean, dashboardUrl?: string): string {
  const directory = coverage.expansionDirectory ?? { active: 0, shown: 0, selected: 0 };
  const picked = directory.picked ?? directory.selected;
  const summary = english ? [
    `Chats read: ${coverage.chatsRead} · Active in directory: ${directory.active} · Shown to AI: ${directory.shown} · Selected by AI: ${picked}`,
    ...(picked > directory.selected ? [`Expansion groups included within the limit: ${directory.selected}`] : []),
    `Sessions read: ${coverage.sessionsRead} · Unavailable: ${coverage.sessionsSkipped}`,
    `Coverage truncated: ${coverage.truncated ? 'Yes' : 'No'}`,
  ] : [
    `已读群 ${coverage.chatsRead} 个 · 目录活跃群 ${directory.active} 个 · AI 看了 ${directory.shown} 个、选了 ${picked} 个`,
    ...(picked > directory.selected ? [`按扩展群上限纳入 ${directory.selected} 个`] : []),
    `已读会话 ${coverage.sessionsRead} 个 · 不可读会话 ${coverage.sessionsSkipped} 个`,
    `覆盖是否截断：${coverage.truncated ? '是' : '否'}`,
  ];
  const selectedGaps = coverage.chatsSkipped.filter(gap => gap.reason !== 'not_selected');
  const unselected = coverage.chatsSkipped.filter(gap => gap.reason === 'not_selected');
  const gaps = [...selectedGaps, ...unselected].map(({ chatId, name, reason }) => {
    const label = name && name !== chatId ? `${name}（${chatId}）` : chatId;
    return [label, improvementCoverageGapReason(reason, english)].filter(Boolean).join(english ? ': ' : '：');
  });
  const card = {
    config: { wide_screen_mode: true },
    header: { template: 'green', title: { tag: 'plain_text', content: english
      ? 'This review found no changes to suggest' : '本次复盘没有找到需要改进的地方' } },
    elements: [
      { tag: 'markdown', content: summary.join('\n') },
      ...(gaps.length ? [{ tag: 'div', text: { tag: 'plain_text', content: '' } }] : []),
      ...(dashboardUrl ? [progressButton(english, dashboardUrl, 'default')] : []),
    ],
  };
  if (gaps.length) {
    // Leave room for the outer IM JSON body and link rewriting. Full coverage
    // is retained on the run, including entries that cannot fit in one DM.
    const block = card.elements[1] as { text: { content: string } };
    const body = (lines: string[], remaining: number) => [
      english ? 'Skipped or partly covered' : '跳过或未读全的群',
      ...lines,
      ...(remaining ? [english ? `${remaining} more coverage entries` : `另有 ${remaining} 条覆盖缺口`] : []),
    ].join('\n');
    const shown: string[] = [];
    block.text.content = body(shown, gaps.length);
    let remainingBytes = 27_000 - Buffer.byteLength(JSON.stringify({ content: JSON.stringify(card) }));
    for (const gap of gaps) {
      // The line is escaped both inside the card and inside the IM body.
      const size = Buffer.byteLength(JSON.stringify(JSON.stringify(gap + '\n'))) - 6;
      if (size > remainingBytes) break;
      shown.push(gap);
      remainingBytes -= size;
    }
    block.text.content = body(shown, gaps.length - shown.length);
  }
  return JSON.stringify(card);
}

function skillPublicationText(job: SkillPublication, english: boolean): string {
  const message: Record<SkillPublication['status'], [string, string]> = {
    pending: ['等待查询来源版本', 'Waiting to check the source version'],
    publishing: ['正在发布', 'Publishing'],
    syncing: ['来源已发布，正在更新本机版本', 'Source published. Updating the local version'],
    published: ['已发布', 'Published'],
    source_updated: [`来源已更新至 ${job.latestVersion}，需要人工合并`, `Source is now at ${job.latestVersion}. Manual merge required`],
    failed: ['发布未完成，本机改动已保留', 'Publication failed. Local changes were kept'],
    interrupted: ['发布中断，请到来源确认结果', 'Publication was interrupted. Check the source before retrying'],
    local_changed: ['来源已发布，本机文件已变化或无法更新', 'Source published. The local file changed or could not be updated'],
    canceled: ['已取消发布', 'Publication canceled'],
  };
  return `${job.registry}/${job.name} ${job.version} · ${message[job.status][english ? 1 : 0]}`;
}

export function buildSkillPublicationCard(job: SkillPublication, english: boolean, dashboardUrl?: string): string {
  return JSON.stringify({
    config: { wide_screen_mode: true },
    header: { template: 'orange', title: { tag: 'plain_text', content: english ? 'Oncall Skill publication' : 'Oncall Skill 发布' } },
    elements: [
      { tag: 'div', text: { tag: 'plain_text', content: skillPublicationText(job, english) } },
      ...(dashboardUrl ? [progressButton(english, dashboardUrl, 'primary')] : []),
    ],
  });
}

export function buildOncallImprovementFailureCard(error: string, english: boolean, dashboardUrl?: string): string {
  const messages = isCurrentBotCliFailure(error) ? currentBotCliFailureMessages[error] : failureReasons[error] ?? droppedReasons[error];
  const reason = messages?.[english ? 1 : 0];
  const body = reason ?? (english ? `The review could not finish (error code: ${markdown(error)}).`
    : `本次复盘未能完成（错误码：${markdown(error)}）。`);
  return JSON.stringify({
    config: { wide_screen_mode: true },
    header: { template: 'orange', title: { tag: 'plain_text', content: english ? 'Oncall review failed' : 'Oncall 复盘失败' } },
    elements: [
      { tag: 'markdown', content: body },
      ...(dashboardUrl ? [progressButton(english, dashboardUrl, 'primary')] : []),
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
        ? 'It usually takes a few minutes. The bot will send the result here when the review finishes.'
        : '一般要几分钟。复盘结束后，Bot 会在这里发结果。' },
      ...(dashboardUrl ? [{ tag: 'action', actions: [{ tag: 'button', type: 'default', url: dashboardUrl,
        text: { tag: 'plain_text', content: english ? 'View progress' : '看进展' } }] }] : []),
    ],
  });
}
