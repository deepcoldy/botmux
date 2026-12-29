export const BOT_MEMORY_PROPOSAL_ACTION = 'bot_memory_proposal_decision';

const MAX_VISIBLE_CHANGES = 12;
const MAX_SUMMARY_CHARS = 160;
const MAX_DIFF_PREVIEW_CHARS = 320;
const MAX_BACKTICK_RUN = 8;

export interface BotMemoryCardChange {
  action: 'create' | 'update';
  path: string;
  category: string;
  title: string;
  summary: string;
  diffPreview: string;
  addedLines: number;
  removedLines: number;
}

export interface BotMemoryCardProposal {
  suppressed?: Array<{ title: string; matches: Array<{ rejectionTitle: string }> }>;
  submittedChoices?: Array<'write' | 'skip' | 'never'>;
  id: string;
  nonce: string;
  status: 'pending' | 'applied' | 'rejected' | 'conflict';
  createdAt: string;
  commitSha?: string | null;
  conflictPaths?: string[];
  processedInboxPaths: string[];
  processedTraceSessionIds: string[];
  changes: BotMemoryCardChange[];
}

function markdown(text: string): string {
  return text
    .replace(/[&<>]/g, char => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;' }[char]!))
    .replace(/[\\`*_{}\[\]()#+.!|~-]/g, '\\$&');
}

function truncate(text: string, maxChars: number): string {
  if (text.length <= maxChars) return text;
  return `${text.slice(0, maxChars)}…`;
}

function inlineCode(text: string): string {
  const safe = text
    .replace(/[\r\n]+/g, ' ')
    .replace(/[&<>]/g, char => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;' }[char]!))
    .replace(/`{9,}/g, '`'.repeat(MAX_BACKTICK_RUN));
  const maxRun = (safe.match(/`+/g) ?? []).reduce((max, run) => Math.max(max, run.length), 0);
  const delim = '`'.repeat(maxRun + 1);
  const needsPad = safe.startsWith('`')
    || safe.endsWith('`')
    || (safe.startsWith(' ') && safe.endsWith(' ') && safe.trim().length > 0);
  return needsPad ? `${delim} ${safe} ${delim}` : `${delim}${safe}${delim}`;
}

function fencedCodeBlock(text: string, maxChars: number): string {
  const trimmed = text.replace(/\s+$/, '');
  const truncated = truncate(trimmed, maxChars);
  // Cap backtick runs first so the dynamic fence cannot grow unboundedly and push
  // the card over Feishu's size limit; then choose a fence strictly longer than
  // any remaining run to prevent backtick breakout injection.
  const safe = truncated
    .replace(/[&<>]/g, char => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;' }[char]!))
    .replace(/`{9,}/g, '`'.repeat(MAX_BACKTICK_RUN));
  const maxRun = (safe.match(/`+/g) ?? []).reduce((max, run) => Math.max(max, run.length), 0);
  const fence = '`'.repeat(Math.max(3, maxRun + 1));
  return `${fence}\n${safe}\n${fence}`;
}

function safeDashboardUrl(url: string | undefined): string | undefined {
  if (!url) return undefined;
  const trimmed = url.trim();
  if (!/^https?:\/\//i.test(trimmed)) return undefined;
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return undefined;
    return trimmed;
  } catch {
    return undefined;
  }
}

function headerTemplate(status: BotMemoryCardProposal['status']): 'blue' | 'green' | 'grey' | 'orange' {
  switch (status) {
    case 'pending': return 'blue';
    case 'applied': return 'green';
    case 'rejected': return 'grey';
    case 'conflict': return 'orange';
  }
}

function statusFooterText(proposal: BotMemoryCardProposal, english: boolean): string | undefined {
  if (proposal.status === 'pending') return undefined;
  if (proposal.status === 'applied') {
    const shortSha = proposal.commitSha?.trim().slice(0, 7);
    if (english) {
      return shortSha
        ? `✅ Approved and written to memory (${shortSha})`
        : '✅ Approved and written to memory';
    }
    return shortSha
      ? `✅ 已确认写入记忆库（${shortSha}）`
      : '✅ 已确认写入记忆库';
  }
  if (proposal.status === 'rejected') {
    if (proposal.submittedChoices?.some((choice) => choice === 'never')) {
      return english
        ? "Items marked Don't remember were added to the Don't remember list. Formal memory was not modified."
        : '选择不记的内容已加入不记清单，未修改正式记忆';
    }
    return english
      ? 'Proposal rejected. Formal memory was not modified.'
      : '已忽略本次提案，未修改正式记忆';
  }
  const conflictList = (proposal.conflictPaths ?? [])
    .map(p => p.trim())
    .filter(Boolean)
    .join(english ? ', ' : '、');
  if (english) {
    return conflictList
      ? `⚠️ Target memory changed with conflicts (${conflictList}). Please review in Dashboard.`
      : '⚠️ Target memory changed with conflicts. Please review in Dashboard.';
  }
  return conflictList
    ? `⚠️ 目标记忆已被修改，存在冲突（${conflictList}），请在 Dashboard 查看`
    : '⚠️ 目标记忆已被修改，存在冲突，请在 Dashboard 查看';
}

function formatChangeMarkdown(change: BotMemoryCardChange, english: boolean): string {
  const actionLabel = change.action === 'create'
    ? (english ? 'New' : '新增')
    : (english ? 'Update' : '更新');
  const titleLine = `**${markdown(`[${actionLabel}] ${change.category} · ${change.title}`)}** ${inlineCode(change.path)} (+${change.addedLines} / -${change.removedLines})`;
  const parts = [titleLine];
  const summary = change.summary.trim();
  if (summary) {
    parts.push(markdown(truncate(summary, MAX_SUMMARY_CHARS)));
  }
  const diff = change.diffPreview.trim();
  if (diff) {
    return `${parts.join('\n')}\n\n${fencedCodeBlock(change.diffPreview, MAX_DIFF_PREVIEW_CHARS)}`;
  }
  return parts.join('\n');
}

function dashboardLinkButton(dashboardUrl: string, english: boolean): Record<string, unknown> {
  return {
    tag: 'button',
    type: 'default',
    text: { tag: 'plain_text', content: english ? 'View full diff' : '查看完整对比' },
    behaviors: [{ type: 'open_url', default_url: dashboardUrl }],
  };
}

function suppressionText(title: string, rejectionTitle: string, english: boolean): string {
  return english
    ? `“${markdown(title)}” has the same meaning as “${markdown(rejectionTitle)}” in the Don't remember list`
    : `「${markdown(title)}」与不记清单中的「${markdown(rejectionTitle)}」意思相同`;
}

export function buildBotMemoryProposalCard(
  proposal: BotMemoryCardProposal,
  opts: { botName: string; english: boolean; dashboardUrl?: string },
): string {
  const { english } = opts;
  const botName = opts.botName.replace(/[\r\n]+/g, ' ').trim();
  const titleBase = english ? 'Memory update proposal' : '长期记忆更新提案';
  const headerTitle = botName ? `${titleBase} · ${botName}` : titleBase;

  const createdCount = proposal.changes.filter(c => c.action === 'create').length;
  const updatedCount = proposal.changes.filter(c => c.action === 'update').length;
  const traceCount = proposal.processedTraceSessionIds.length;
  const inboxCount = proposal.processedInboxPaths.length;

  const overview = english
    ? `${createdCount} created · ${updatedCount} updated · Sources: ${traceCount} conversation(s), ${inboxCount} inbox note(s)`
    : `新增 ${createdCount} 篇 · 更新 ${updatedCount} 篇 · 来源：${traceCount} 段对话、${inboxCount} 条便签`;

  if (proposal.status === 'pending') {
    const controls: Array<Record<string, unknown>> = [];
    for (const [index, change] of proposal.changes.entries()) {
      controls.push({ tag: 'markdown', content: `**${markdown(change.title)}**\n${markdown(truncate(change.summary, MAX_SUMMARY_CHARS))}` });
      const options = [
        { text: { tag: 'plain_text', content: english ? 'Write' : '写入' }, value: 'write' },
        { text: { tag: 'plain_text', content: english ? "Don't remember" : '不记' }, value: 'never' },
      ];
      const saved = proposal.submittedChoices?.[index];
      // A saved legacy skip must retain its original ignore-once meaning.
      const savedOption = saved === 'skip'
        ? { text: { tag: 'plain_text', content: english ? 'Ignore this time' : '忽略本次' }, value: 'skip' }
        : options.find(option => option.value === saved);
      controls.push({ tag: 'select_static', name: `memory_choice_${index}`, required: true,
        initial_index: 1, options: savedOption ? [savedOption] : options });
    }
    const decisions = proposal.changes.length ? [
      ['submit', english ? 'Submit' : '提交'], ['approve', english ? 'Write all' : '全部写入'],
      ['never_all', english ? "Don't remember any" : '全部不记'],
    ] : [['approve', english ? 'Write all' : '全部写入'], ['reject', english ? 'Ignore this time' : '忽略本次']];
    for (const [decision, label] of decisions) {
      controls.push({ tag: 'button', name: `memory_${decision}`, type: decision === 'submit' ? 'primary' : 'default',
        ...(proposal.submittedChoices && decision !== 'submit' && (decision === 'reject' || proposal.submittedChoices.some((choice) =>
          choice !== (decision === 'approve' ? 'write' : 'never'))) ? { disabled: true } : {}),
        text: { tag: 'plain_text', content: label }, form_action_type: 'submit',
        behaviors: [{ type: 'callback', value: { action: BOT_MEMORY_PROPOSAL_ACTION, decision, proposalId: proposal.id, nonce: proposal.nonce } }] });
    }
    const bodyElements: Array<Record<string, unknown>> = [{ tag: 'markdown', content: overview }, { tag: 'markdown',
      content: english ? "Items you don't remember won't be suggested again. Remove them from the Don't remember list in Dashboard."
        : '不记的内容以后不再提，可在 Dashboard 的不记清单里移除。' }];
    if (proposal.changes.length === 0 && proposal.processedInboxPaths.length) {
      bodyElements.push({ tag: 'markdown', content: proposal.processedInboxPaths.map(inlineCode).join('、') });
    }
    if (proposal.suppressed?.length) bodyElements.push({ tag: 'markdown', content:
      `${english ? `Blocked ${proposal.suppressed.length}` : `拦下 ${proposal.suppressed.length} 条`}\n${proposal.suppressed.map((entry) =>
        entry.matches.map((match) => suppressionText(entry.title, match.rejectionTitle, english)).join('\n')).join('\n')}` });
    bodyElements.push({ tag: 'form', name: 'memory_proposal', elements: controls });
    const url = safeDashboardUrl(opts.dashboardUrl);
    if (url) bodyElements.push({ tag: 'button', type: 'default', text: { tag: 'plain_text', content: english ? 'View full diff' : '查看完整对比' },
      behaviors: [{ type: 'open_url', default_url: url }] });
    return JSON.stringify({ schema: '2.0', config: { width_mode: 'fill' },
      header: { template: 'blue', title: { tag: 'plain_text', content: headerTitle } }, body: { elements: bodyElements } });
  }

  const visibleChanges = proposal.changes.slice(0, MAX_VISIBLE_CHANGES);
  const hiddenCount = proposal.changes.length - visibleChanges.length;
  const dashboardUrl = safeDashboardUrl(opts.dashboardUrl);

  const elements: Array<Record<string, unknown>> = [
    { tag: 'markdown', content: overview },
    ...((proposal.suppressed?.length ?? 0) ? [{ tag: 'markdown', content:
      `${english ? `Blocked ${proposal.suppressed!.length}` : `拦下 ${proposal.suppressed!.length} 条`}\n${proposal.suppressed!.map((entry) =>
        entry.matches.map((match) => suppressionText(entry.title, match.rejectionTitle, english)).join('\n')).join('\n')}` }] : []),
    ...visibleChanges.map(change => ({
      tag: 'markdown',
      content: formatChangeMarkdown(change, english),
    })),
  ];

  if (proposal.changes.length === 0 && proposal.processedInboxPaths.length > 0) {
    const visibleInbox = proposal.processedInboxPaths
      .slice(0, MAX_VISIBLE_CHANGES)
      .map(p => inlineCode(p))
      .join('、');
    const extraInbox = proposal.processedInboxPaths.length - Math.min(proposal.processedInboxPaths.length, MAX_VISIBLE_CHANGES);
    const inboxLine = english
      ? `**Inbox notes to archive (no formal page edits):** ${proposal.processedInboxPaths.slice(0, MAX_VISIBLE_CHANGES).map(p => inlineCode(p)).join(', ')}${extraInbox > 0 ? ` (+${extraInbox} more)` : ''}`
      : `**待归档便签（无正式页面改动）：** ${visibleInbox}${extraInbox > 0 ? ` 等共 ${proposal.processedInboxPaths.length} 条` : ''}`;
    elements.push({ tag: 'markdown', content: inboxLine });
  }

  if (hiddenCount > 0) {
    elements.push({
      tag: 'markdown',
      content: english
          ? `${hiddenCount} more change(s) not shown. View the full diff in Dashboard.`
          : `另有 ${hiddenCount} 篇变更，请在 Dashboard 查看完整对比`,
    });
  }

  const footer = statusFooterText(proposal, english);
  if (footer) {
    elements.push({
      tag: 'markdown',
      content: markdown(footer),
    });
  }
  if (proposal.status === 'conflict' && dashboardUrl) {
    elements.push(dashboardLinkButton(dashboardUrl, english));
  }

  return JSON.stringify({
    schema: '2.0',
    config: { width_mode: 'fill' },
    header: {
      template: headerTemplate(proposal.status),
      title: { tag: 'plain_text', content: headerTitle },
    },
    body: { elements },
  });
}
