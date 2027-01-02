import type { BotConfig } from '../../bot-registry.js';
import type { CotEntry } from '../../types.js';
import { t } from '../../i18n/index.js';
import { subjectFromArgsString } from '../../services/cot-subject.js';
import { stripTrailingMemoryCitation, stripTrailingMemoryCitationAndSentinel } from '../../services/bridge-fallback-gate.js';
import { resolveReplyFooterPolicy } from '../../services/reply-footer.js';
import {
  collapseThinkingActivity, replyCardAskSnapshotMatches, replyCardIsTerminal,
  type ReplyCardTool, type TurnReplyCardRecord, type ReplyCardActivity,
} from '../../services/turn-reply-card.js';
import { buildTurnReplyAskElements, turnReplyAskSummary } from './turn-reply-ask-elements.js';
import { ASK_CARD_COLORS, ASK_CARD_ELEMENT_LIMIT, countCardElements, larkCardText, markdownNode } from './ask-card-look.js';
import { buildCardBodyElements, cardUsageFooterSegment, cardUsageRuntimeSegment, createReplyCard, prepareCardMarkdown, stripCardMarkdownImages } from './md-card.js';
import { TURN_REPLY_CARD_MAX_BYTES, turnReplyCardRequestBytes } from './turn-reply-card-size.js';
import { markGroupContextCardPurpose } from './group-context-card.js';
import { repairCardStrongPunctuation } from './card-strong-punctuation.js';
import { protectCardMarkdownUrls } from './card-markdown-urls.js';
import { readGlobalConfigBestEffort } from '../../global-config.js';
import { normalizeBrand, type Brand } from './lark-hosts.js';
import { buildNextStepElement, NEXT_STEP_ELEMENT_ID } from './next-step-card.js';
import { stripFeedbackElements } from './skill-feedback-card.js';
import { buildRecapElement, TURN_RECAP_ELEMENT_ID } from './turn-recap-card.js';
import { buildCurrentActivityElements, buildTaskProgressElements, TASK_PROGRESS_TURN_ELEMENT_ID } from './task-progress-elements.js';
import { isTaskProgressElementId } from './task-progress-element-id.js';
import { isTaskProgressSettled, type SessionTaskProgressSnapshot } from '../../services/session-task-progress.js';
import { getAskSnapshot } from '../../core/ask-broker.js';
import { neutralizeLarkAtTags } from '../../services/send-policy.js';

export interface TurnReplyCardPresentation {
  executionLine?: string;
  locale?: 'zh' | 'en';
  showProcess: boolean;
  showTools?: boolean;
  showToolResults: boolean;
  canStop: boolean;
  workingDir?: string;
  showLiveUsage?: boolean;
  /** 旁路提取的话题内任务步骤与子话题/原生子会话进度（已通过开关与阈值门控）。 */
  taskProgress?: SessionTaskProgressSnapshot;
  codexSummary?: boolean;
  toolActivity?: import('../../services/task-progress-activity.js').ToolActivity;
  showModelInfo?: boolean;
  showEffortSource?: boolean;
  /** An unconnected `botmux send` process may retain the last host-rendered Ask
   *  footer instead of dropping its live-only owner hint. Recovery never opts in. */
  preserveStoredAskFooter?: boolean;
  larkBrand?: Brand;
}

/** Extract tools without mixing provider-supplied reasoning into tool output. */
export function publicReplyCardTools(entries: readonly CotEntry[], showResults: boolean): ReplyCardTool[] {
  const tools = new Map<string, ReplyCardTool>();
  for (const entry of entries) {
    if (entry.kind === 'tool_call') {
      tools.set(entry.id, {
        id: entry.id, name: entry.name,
        subject: entry.subject || subjectFromArgsString(entry.args),
        ...(entry.compact ? { compactStatus: 'pending' } : {}),
      });
    } else if (entry.kind === 'tool_result') {
      const tool = tools.get(entry.id);
      if (tool) {
        tool.completed = true;
        if (tool.compactStatus) tool.compactStatus = entry.compactStatus ?? 'done';
        else if (entry.failed) tool.failed = true;
        if (showResults) tool.result = entry.result;
      }
    }
  }
  return [...tools.values()];
}

/** Only text already emitted by the CLI is available here (often a summary).
 *  When `showThinking` is false, internal `thinking` entries are omitted while
 *  mid-turn assistant narration (`text`) and tool nodes remain visible. */
export function publicReplyCardActivity(entries: readonly CotEntry[], showThinking = true, stripSentinels = true): ReplyCardActivity[] {
  return entries.flatMap((entry, index): ReplyCardActivity[] => {
    if (entry.kind === 'thinking') {
      return showThinking ? [{ kind: 'thinking', id: `thinking:${index}`, text: entry.text }] : [];
    }
    if (entry.kind === 'text') {
      const cleaned = stripSentinels
        ? stripTrailingMemoryCitationAndSentinel(entry.text)
        : stripTrailingMemoryCitation(entry.text);
      return cleaned.trim().length > 0 ? [{ kind: 'thinking', id: `thinking:${index}`, text: cleaned }] : [];
    }
    return entry.kind === 'tool_call' ? [{ kind: 'tool', id: entry.id }] : [];
  });
}

function bounded(text: string, bytes: number, measure = (value: string) => Buffer.byteLength(value, 'utf8')): string {
  if (measure(text) <= bytes) return text;
  if (bytes < measure('…')) return '';
  let result = '';
  let size = 0;
  for (const char of text) {
    size += measure(char);
    if (size > bytes - measure('…')) break;
    result += char;
  }
  return `${result}…`;
}

function publicText(text: string): string {
  // Tool arguments/results are display data; never execute their @mentions.
  const withoutMentions = text.replace(/<at\b[^>]*>[\s\S]*?<\/at>/gi, '[mention]');
  // This text has no image-upload path: strip image syntax so an invalid key in
  // the process panel cannot get the whole card rejected (which would also
  // delete the body's valid images via the whole-card fallback). Code examples,
  // escaped syntax and ordinary links are preserved.
  // Stripping a bare fragment is only half the job: this text is later PREFIXED
  // (`💬 `) and JOINED with other entries, and either step can move a fence so
  // that image syntax which was inert here becomes a live token. Every place
  // that assembles rendered markdown therefore strips the COMPOSED result too.
  return stripCardMarkdownImages(withoutMentions)
    .replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

/** Model narration is markdown prose rendered by Feishu, like the reply body:
 * apply the same strong-emphasis punctuation repair and URL protection
 * (tool output stays raw). */
function narrationText(text: string, larkBrand?: Brand): string {
  const withoutMentions = text.replace(/<at\b[^>]*>[\s\S]*?<\/at>/gi, '[mention]');
  const sidebarDomains = readGlobalConfigBestEffort().dashboard?.sidebarLinkDomains;
  return protectCardMarkdownUrls(
    repairCardStrongPunctuation(stripCardMarkdownImages(withoutMentions)),
    sidebarDomains?.length
      ? { domains: sidebarDomains, brand: normalizeBrand(larkBrand ?? process.env.BOTMUX_LARK_BRAND) }
      : undefined,
  ).replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

/** Match the tool categories used by CoT, including Codex's exec command names. */
function toolIcon(name: string): string {
  const n = name.toLowerCase();
  if (/bash|shell|command|(^|[^a-z])exec([^a-z]|$)/.test(n)) return '💻';
  if (/write|edit|patch/.test(n)) return '✏️';
  if (/read|notebook/.test(n)) return '📖';
  if (/grep|glob|search|fetch/.test(n)) return '🔍';
  if (/task|todo|plan/.test(n)) return '📋';
  return '🔧';
}

function toolLine(tool: ReplyCardTool, subjectLimit = Infinity, locale?: 'zh' | 'en'): string {
  if (tool.compactStatus) {
    const label = tool.name === 'apply_patch' ? t('cot.tool.write', {}, locale) : tool.name;
    const title = tool.name === 'shell' && tool.subject ? tool.subject : label;
    const subject = tool.name !== 'shell' && tool.subject ? (tool.name === 'apply_patch' ? ' · ' : ' ') + publicText(tool.subject) : '';
    const status = tool.compactStatus === 'failed' ? ' ✗' : tool.compactStatus === 'succeeded' ? ' ✓'
      : tool.compactStatus === 'unknown' ? ' · ' + t('cot.compact.unknown', {}, locale) : '';
    return `${toolIcon(tool.name)} **${publicText(title)}**${status}${subject}`;
  }
  return `${toolIcon(tool.name)} **${bounded(publicText(tool.name), 120)}**${tool.failed ? ' ✗' : tool.completed ? ' ✓' : ''}`
    + (tool.subject ? ` · ${publicText(bounded(tool.subject, subjectLimit))}` : '');
}

interface ProcessEntry { kind: 'tool' | 'text'; content: string; label?: string }
interface ProcessPreview { content: string; shownTools: number }

// Markdown is inside a card JSON string, itself inside the request JSON.
// Subtract the two string envelopes to measure its additive wire cost.
function processTextBytes(text: string): number {
  return Buffer.byteLength(JSON.stringify(JSON.stringify(text)), 'utf8') - 6;
}

function closeProcessCodeFence(text: string): string {
  // An upstream excerpt or our size clipping may end inside a code block.
  // Keep that block from swallowing later entries and the truncation notice.
  let openFence = '';
  for (const line of text.split('\n')) {
    const fence = line.match(/^ {0,3}(`{3,}|~{3,})(.*)$/);
    if (!fence) continue;
    if (!openFence) {
      // A backtick fence's info string cannot contain backticks. Such a line
      // may be inline code, so appending a closing fence would open a new block.
      if (fence[1][0] === '`' && fence[2].includes('`')) continue;
      openFence = fence[1];
    } else if (fence[1][0] === openFence[0] && fence[1].length >= openFence.length && !fence[2].trim()) openFence = '';
  }
  return text + (openFence ? `\n${openFence}` : '');
}

function boundedProcessEntry(text: string, limit: number): string {
  let budget = limit;
  while (budget > 0) {
    const result = closeProcessCodeFence(bounded(text, budget, processTextBytes));
    const excess = processTextBytes(result) - limit;
    if (excess <= 0) return result;
    budget -= excess;
  }
  return '';
}

function processPreview(entries: ProcessEntry[], byteLimit: number, notice: string): ProcessPreview {
  const tools = entries.filter(entry => entry.kind === 'tool');
  const texts = entries.filter(entry => entry.kind === 'text');
  const cost = (entry: ProcessEntry) => processTextBytes(entry.content) + processTextBytes('\n');
  const totalCost = (group: ProcessEntry[]) => group.reduce((sum, entry) => sum + cost(entry), 0);
  // Only on overflow: keep recent entries from both categories, lending unused
  // space to the other so progress cannot consume the entire tool history.
  const toolBudget = Math.min(totalCost(tools), Math.max(Math.floor(byteLimit / 2), byteLimit - totalCost(texts)));
  const rendered = new Map<ProcessEntry, string>();
  const fit = (group: ProcessEntry[], budget: number) => {
    for (let index = group.length - 1; index >= 0; index--) {
      const entry = group[index];
      if (cost(entry) <= budget) {
        rendered.set(entry, entry.content);
        budget -= cost(entry);
      } else {
        // If even the newest entry is too large, retain its beginning. Never
        // count a tool whose label cannot fit as a displayed tool call.
        const limit = budget - processTextBytes('\n');
        if (index === group.length - 1 && limit >= processTextBytes((entry.label ?? '') + '…')) {
          const clipped = boundedProcessEntry(entry.content, limit);
          if (clipped && (!entry.label || clipped.startsWith(entry.label))) rendered.set(entry, clipped);
        }
        break;
      }
    }
  };
  fit(tools, toolBudget);
  fit(texts, byteLimit - toolBudget);
  const content = entries.filter(entry => rendered.has(entry)).map(entry => rendered.get(entry)!).join('\n');
  return { content: content ? `${content}\n\n${notice}` : notice, shownTools: tools.filter(entry => rendered.has(entry)).length };
}

function stripElementI18n(element: Record<string, any>): Record<string, any> {
  if (!('i18n_content' in element)) return element;
  const { i18n_content: _dropped, ...rest } = element;
  return rest;
}

/** Reuse only the previous Ask footer, never its authorization or answer state. */
function restoreStoredAskFooter(elements: Array<Record<string, any>>, lastCard: string, singleAskRecord: boolean, includeI18n = true): Array<Record<string, any>> {
  try {
    const previous = JSON.parse(lastCard).body?.elements;
    if (!Array.isArray(previous)) return elements;
    const stored = new Map(previous.filter(element => element?.tag === 'markdown' && typeof element.element_id === 'string')
      .map(element => [element.element_id, element]));
    return elements.map(element => {
      const id = element.element_id;
      if (typeof id !== 'string' || !id.startsWith('botmux_turn_control_ask_')) return element;
      const restored = stored.has(id) ? stored.get(id)
        : (() => {
          // Pre-hash cards used only the numeric suffix. A single-Ask record proves
          // there is no other question whose footer could be inherited here.
          const legacyId = singleAskRecord
            ? id.match(/^(botmux_turn_control_ask_)[0-9a-f]{16}_(\d+)$/)?.slice(1).join('') : undefined;
          return legacyId && stored.has(legacyId) ? stored.get(legacyId) : undefined;
        })();
      if (!restored) return element;
      return includeI18n ? restored : stripElementI18n(restored);
    });
  } catch {
    return elements;
  }
}

export function buildTurnReplyCard(record: TurnReplyCardRecord, presentation: TurnReplyCardPresentation): string {
  const en = presentation.locale === 'en';
  const terminal = replyCardIsTerminal(record);
  const storedFooterFor = new Set<string>();
  const displayAsks = (record.asks ?? []).map(entry => {
    if (entry.result && !entry.runtimeInvalidated) return entry;
    const live = getAskSnapshot(entry.ask.askId);
    if (presentation.preserveStoredAskFooter && !live) storedFooterFor.add(entry.ask.askId);
    const { ownerAnswererOpenId: _owner, ...stored } = entry.ask;
    // A record is display history, not an authorization source. Match the
    // broker's exact card/session binding before using its current state.
    const ask = live && replyCardAskSnapshotMatches(record, stored, live) ? live : stored;
    // A broker outcome can be durable before the reply-card result write lands.
    // Use it for both pending-control filtering and the activity summary.
    return { ...entry, ask, ...(ask.result ? { result: ask.result, runtimeInvalidated: undefined } : {}) };
  });
  const pendingAsks = displayAsks.filter(entry => !entry.result && !entry.ask.settled);
  // Native thinking carries the runtime status, so only its opt-in turns drop the in-card chrome.
  const simpleFinal = record.nativeCot === true && !!record.finalCard && record.phase === 'completed' && !pendingAsks.length;
  const compactRuntime = record.nativeCot === true && !terminal && !record.finalCard && !pendingAsks.length;
  const phaseLabels = en
    ? { queued: 'Queued', working: 'Working', waiting: 'Waiting for a response', stopping: 'Stopping', completed: 'Completed', failed: 'Failed', cancelled: 'Stopped', ambiguous: 'Interrupted', superseded: 'Continued in a later message' }
      : { queued: '等待执行', working: '处理中', waiting: '等待响应', stopping: '正在停止', completed: '已完成', failed: '执行失败', cancelled: '已停止', ambiguous: '执行状态待确认', superseded: '已由后续消息接续' };
  const phaseIcons = { queued: '⏳', working: '💭', waiting: '⏳', stopping: '⏹', completed: '✅', failed: '❌', cancelled: '⏹', ambiguous: '⚠️', superseded: '↪️' };
  const toolCount = presentation.showProcess && presentation.showTools !== false ? record.tools.length : 0;
  const duration = record.durationMs !== undefined ? record.durationMs
    : !terminal && record.startedAtMs ? Date.now() - record.startedAtMs : undefined;
  const liveLine = record.phase === 'working' && !pendingAsks.length && !record.finalCard && presentation.showProcess
    ? presentation.executionLine : undefined;
  const title = liveLine ?? [
    pendingAsks.length ? (en ? 'Waiting for your response' : '等待你确认') : phaseLabels[record.phase],
    duration !== undefined ? `${(Math.max(0, duration) / 1000).toFixed(1)}s` : '',
  ].filter(Boolean).join(' · ');

  const card = record.finalCard
    ? JSON.parse(record.finalCard) as ReturnType<typeof createReplyCard>
    : createReplyCard([]);
  if (record.overflowMessageId) {
    // Keep the canonical footer and action controls. Full original content
    // is in the native attachment; a visible notice always accompanies it.
    card.body.elements = card.body.elements.filter(element =>
      element.element_id === 'botmux_reply_footer' || element.element_id === 'botmux_reply_actions'
      || element.element_id === 'botmux_feedback'
      || element.element_id === 'botmux_oncall_group');
    card.body.elements.unshift({ tag: 'markdown', content: en
      ? 'The full answer is included in this turn’s **Markdown attachment**.'
      : '完整答复较长，已作为本轮的 **Markdown 附件**发送，请查看附件。' });
  }

  if (pendingAsks.length) {
    // The Ask itself goes in last (below), once the rest of the card is known.
    if (pendingAsks.length > 1) {
      card.body.elements.push(markdownNode(larkCardText(presentation.locale ?? 'zh', loc => loc === 'en'
        ? `${pendingAsks.length - 1} more requests will appear after this one is answered.`
        : `还有 ${pendingAsks.length - 1} 个待回答请求，完成当前问题后依次显示。`), {
        element_id: 'botmux_turn_control',
        text_size: 'notation',
      }) as any);
    }
  }
  let inlineProgress: string | undefined;
  let hasSummary = false;
  if (!record.finalCard && !pendingAsks.length) {
    const latest = record.progress.at(-1);
    const stageLabelKeys = {
      worktree_preparing: 'worker.turn_reply_stage.worktree_preparing',
      session_starting: 'worker.turn_reply_stage.session_starting',
      input_submitting: 'worker.turn_reply_stage.input_submitting',
      model_running: 'worker.turn_reply_stage.model_running',
      tool_running: 'worker.turn_reply_stage.tool_running',
    } as const;
    const stageText = !terminal && record.stage
      ? t(stageLabelKeys[record.stage], undefined, en ? 'en' : 'zh')
      : undefined;
    // Live progress is display-only text with no image upload path, just like
    // the process panel: strip its image syntax BEFORE the body renderer. The
    // renderer's key-aware normalization would otherwise keep a key-shaped but
    // invalid token (hallucinated or another Lark app's app-scoped key), which
    // can reject this working PATCH and persist the whole-card downgrade that
    // later deletes the final answer's valid images.
    // The body renderer runs its own fence repair (`unescapeFenceLines`), which
    // can turn escaped fences into real ones and thereby hand back image syntax
    // that was inert when we scanned. Run the same normalization first so the
    // strip sees exactly the text the renderer will parse.
    // A final delivered as a separate message (externalFinal) is delivery
    // fact that overrides the worker's silence inference: with no progress
    // text to show, render no body warning at all — neither the "no reply
    // needed" receipt nor the "missing final answer" warning is honest once an
    // answer is already visible in the chat.
    const externallyDelivered = record.externalFinal === true;
    const silentReceipt = terminal && record.silentTurn
      ? t('worker.turn_terminal_receipt.silent_superseded', undefined, en ? 'en' : 'zh')
      : undefined;
    const suppressMissingFinal = externallyDelivered
      || !!silentReceipt
      || record.phase === 'superseded'
      || record.terminalNotice === true
      || (record.displayRetired === true && !latest);
    const hasDeliveredProgress = record.progressDelivered === true
      || (record.progressDelivered !== false && record.progress.some(text => text.trim().length > 0));
    const missingFinalText = hasDeliveredProgress
      ? t('worker.turn_terminal_receipt.missing_final_progress', undefined, en ? 'en' : 'zh')
      : t('worker.turn_terminal_receipt.missing_final_no_output', undefined, en ? 'en' : 'zh');
    let content = '';
    if (!(record.displayRetired && record.progress.length === 0)) {
      if (latest && (!terminal || !record.answerApart || record.terminalNotice)) {
        content = stripCardMarkdownImages(prepareCardMarkdown(bounded(latest, 6000), presentation.workingDir, 'disabled'));
      } else if (!externallyDelivered && silentReceipt) {
        content = silentReceipt;
      } else if (!terminal) {
        content = stageText ?? (en ? 'Working on your request…' : '正在处理你的请求…');
      }
    }
    // Structured progress owns the plan block and current tool category; public
    // updates are shown verbatim as the latest progress, with earlier updates
    // kept in the process panel instead of inferring status labels from prose.
    const tool = presentation.showTools !== false && record.phase === 'working' ? presentation.toolActivity : undefined;
    const live = presentation.codexSummary && !terminal && presentation.showProcess;
    const hasPlan = !!(live && presentation.taskProgress?.todos);
    const activity = live && !hasPlan
      ? buildCurrentActivityElements(tool, en, TASK_PROGRESS_TURN_ELEMENT_ID) : [];
    if (activity.length) {
      hasSummary = true;
      card.body.elements.push(...activity);
    }
    if (hasPlan) {
      hasSummary = true;
    } else if (content && (latest || !activity.length)) {
      if (live && latest) inlineProgress = latest;
      // Progress prose is model text rendered as card Markdown: neutralize
      // native <at> mentions before the body renderer (same boundary as
      // narrationText and plan rows). Static stage/receipt text has no tags.
      const bodyContent = latest ? neutralizeLarkAtTags(content) : content;
      card.body.elements.push(...buildCardBodyElements(bodyContent, presentation.workingDir, 'disabled', undefined, undefined, undefined, presentation.larkBrand)
        .map((element, index) => ({ ...element, element_id: element.element_id ?? `botmux_turn_progress_${index}` })));
    }
    if (!terminal && stageText && latest) {
      card.body.elements.push({ tag: 'markdown', element_id: 'botmux_turn_stage', text_size: 'notation', content: stageText });
    }
    if (terminal && !suppressMissingFinal) {
      card.body.elements.push({
        tag: 'markdown',
        element_id: latest ? 'botmux_turn_progress_missing_final' : 'botmux_turn_progress_0',
        content: missingFinalText,
      });
    }
  }
  if (terminal && (record.phase === 'failed' || record.phase === 'ambiguous')
    && typeof record.unprocessedQueuedCount === 'number' && record.unprocessedQueuedCount > 0
    && !pendingAsks.length) {
    const count = record.unprocessedQueuedCount;
    const noticeElement = {
      tag: 'markdown' as const,
      element_id: 'botmux_turn_queued_failed_notice',
      content: en
        ? `<font color='orange'>⚠️ ${count} queued follow-up ${count === 1 ? 'message was' : 'messages were'} also not processed. You can retry or resend ${count === 1 ? 'it' : 'them'}.</font>`
        : `<font color='orange'>⚠️ 后续排队的 ${count} 条消息也未处理，可重试或重发。</font>`,
    };
    const footerIndex = card.body.elements.findIndex(element =>
      element.element_id === 'botmux_feedback' || element.element_id === 'botmux_reply_footer'
      || element.element_id === 'botmux_reply_actions');
    card.body.elements.splice(footerIndex < 0 ? card.body.elements.length : footerIndex, 0, noticeElement);
  }

  const process: ProcessEntry[] = [];
  let setProcessPreview: ((preview: ProcessPreview) => void) | undefined;
  if (presentation.showProcess) {
    // A coalesced snapshot often ends in a tool call; keep its preceding
    // narration visible until a newer narration or another card view replaces it.
    const latest = record.activity?.slice().reverse().find(item => item.kind === 'thinking' && item.text.trim());
    if (!terminal && !record.finalCard && !pendingAsks.length && latest?.kind === 'thinking') {
      // Compose first, then strip: the `💭 ` prefix shifts the first line and can
      // un-fence it, exposing image syntax that was inert in the bare text.
      card.body.elements.push({ tag: 'markdown', element_id: 'botmux_turn_thinking', content: stripCardMarkdownImages(`💭 ${narrationText(bounded(latest.text, 600), presentation.larkBrand)}`) });
    }
    if (!hasSummary && !terminal && !record.finalCard && !pendingAsks.length && presentation.showTools !== false && record.tools.length) {
      card.body.elements.push({ tag: 'markdown', element_id: 'botmux_turn_tools', content: stripCardMarkdownImages(record.tools.slice(-2).map(tool =>
        toolLine(tool, 300, presentation.locale),
      ).join('\n')) });
    }
  }
  // The stored activity is canonical and un-collapsed; blank filtering and
  // per-stage thinking dedupe are display-only and also cover records written
  // by older versions that already hold blank or repeated thinking.
  const activity: ReplyCardActivity[] = collapseThinkingActivity(record.activity ?? [
    ...record.progress.map((text, i) => ({ kind: 'progress' as const, id: String(i), text })),
    ...record.tools.map(tool => ({ kind: 'tool' as const, id: tool.id })),
  ]);
  const alreadyVisible = inlineProgress
    ? activity.slice().reverse().find(item => item.kind === 'progress' && item.text === inlineProgress) : undefined;
  for (const item of activity) {
    if (item === alreadyVisible) continue;
    if (item.kind === 'progress') {
      if (hasSummary || terminal || record.finalCard || record.progress.length > 1 || pendingAsks.length) process.push({ kind: 'text', content: `💬 ${narrationText(item.text, presentation.larkBrand)}` });
    } else if (item.kind === 'ask') {
      const entry = displayAsks.find(entry => entry.ask.askId === item.id);
      if (entry?.result) process.push({ kind: 'text', content: turnReplyAskSummary(entry, presentation.locale) });
    } else if (presentation.showProcess && item.kind === 'thinking') {
      process.push({ kind: 'text', content: `💭 ${narrationText(item.text, presentation.larkBrand)}` });
    } else if (presentation.showProcess && presentation.showTools !== false && item.kind === 'tool') {
      const tool = record.tools.find(tool => tool.id === item.id);
      if (tool) {
        const line = toolLine(tool, Infinity, presentation.locale);
        const result = presentation.showToolResults && tool.result ? publicText(tool.result) : '';
        process.push({
          kind: 'tool', label: tool.compactStatus ? line : toolLine({ ...tool, subject: '' }),
          content: line + (tool.compactStatus ? result.replace(/^[✓✗]/, '') : result ? '\n' + result : ''),
        });
      }
    }
  }
  // settledReplyCardProcess=strip/recall 处理过的卡：到点后整块「执行过程」去掉，之后重绘也保持去掉。
  if (process.length && !record.processStripped) {
    for (const entry of process) entry.content = closeProcessCodeFence(entry.content);
    const footerIndex = card.body.elements.findIndex(element =>
      element.element_id === 'botmux_feedback' || element.element_id === 'botmux_reply_footer'
      || element.element_id === 'botmux_reply_actions');
    const panel = {
      tag: 'collapsible_panel', element_id: 'botmux_turn_process', expanded: false,
      background_color: 'grey-50', padding: '4px 12px 12px 12px', margin: '4px 0px 0px 0px',
      border: { color: 'grey-50', corner_radius: '8px' },
      header: {
        title: { tag: 'plain_text', content: '' },
        background_color: 'grey-50', padding: '10px 12px 10px 12px',
        icon: { tag: 'standard_icon', token: 'down_outlined', color: 'grey', size: '16px 16px' },
        icon_position: 'right', icon_expanded_angle: -180,
      },
      elements: [{ tag: 'markdown', content: '' }],
    };
    setProcessPreview = preview => {
      const compact = record.tools.some(tool => tool.compactStatus);
      const unit = compact ? '条工具记录' : '次工具调用';
      const noun = compact ? 'entry' : 'call';
      const tools = `${toolCount} tool ${toolCount === 1 ? noun : compact ? 'entries' : 'calls'}`;
      const toolCountLabel = preview.shownTools < toolCount
        ? (en ? `${preview.shownTools} of ${tools} shown` : `已展示 ${preview.shownTools} / ${toolCount} ${unit}`)
        : (en ? tools : `${toolCount} ${unit}`);
      panel.header.title.content = toolCount
        ? (en ? `📋 Activity (${toolCountLabel})` : `📋 执行过程（${toolCountLabel}）`)
        : presentation.showProcess ? (en ? '📋 Activity' : '📋 执行过程') : (en ? '📋 Turn record' : '📋 本轮记录');
      // Single sink for panel markdown: entries were sanitized individually, but
      // the `💬 `/`💭 ` prefixes, the `\n` join and the fence repair above can all
      // shift a fence and turn previously-inert image syntax into a live token.
      // Strip the final composed string so what the card actually carries is
      // image-free. This also runs inside the size-fitting loop, so the byte
      // accounting below measures the text that is really sent.
      panel.elements[0].content = stripCardMarkdownImages(preview.content);
    };
    setProcessPreview({ content: process.map(entry => entry.content).join('\n'), shownTools: process.filter(entry => entry.kind === 'tool').length });
    card.body.elements.splice(footerIndex < 0 ? card.body.elements.length : footerIndex, 0, panel);
  }

  // A runtime status is separate from a model-authored layout title.
  if (!compactRuntime && !simpleFinal) {
    const durationText = duration !== undefined ? `${(Math.max(0, duration) / 1000).toFixed(1)}s` : '';
    const statusElement = pendingAsks.length
      ? markdownNode(larkCardText(presentation.locale ?? 'zh', loc => `🙋 **${[
        loc === 'en' ? 'Waiting for your response' : '等待你确认',
        durationText,
      ].filter(Boolean).join(' · ')}**`), { element_id: 'botmux_turn_status' })
      : { tag: 'markdown', element_id: 'botmux_turn_status', content: `${phaseIcons[record.phase]} **${title}**` };
    card.body.elements.unshift(statusElement as any);
  }
  // Final cards already carry their frozen runtime identity and cost in botmux_reply_footer.
  const usage = record.usage
    ? presentation.showLiveUsage
      ? cardUsageFooterSegment(
          record.finalCard ? { ...record.usage, cost: undefined } : record.usage,
          presentation.locale,
          'streaming',
        )
      : !record.finalCard && record.usage.cost
        ? cardUsageFooterSegment({ context: null, tokens: null, cost: record.usage.cost }, presentation.locale, 'streaming')
        : null
    : null;
  // Final cards already carry their frozen runtime identity in the footer.
  const runtime = !record.finalCard && presentation.showModelInfo !== false && record.usage
    ? cardUsageRuntimeSegment(record.usage, presentation.locale, { showEffortSource: presentation.showEffortSource }) : null;
  const usageLine = [usage, runtime].filter(Boolean).join(' · ');
  if (usageLine && !compactRuntime && !simpleFinal) card.body.elements.push({ tag: 'markdown', element_id: 'botmux_turn_usage', text_size: 'notation', content: usageLine });
  if (!terminal && !record.finalCard && ['working', 'waiting'].includes(record.phase) && presentation.canStop) {
    card.body.elements.push({ tag: 'column_set', element_id: 'botmux_turn_control_0', columns: [{ tag: 'column', width: 'auto', elements: [{
      tag: 'button', text: { tag: 'plain_text', content: compactRuntime ? (en ? 'Stop' : '停止') : (en ? '⏹ Stop' : '⏹ 停止') },
      type: compactRuntime ? 'default' : 'danger', ...(compactRuntime ? { size: 'small' } : {}),
      behaviors: [{ type: 'callback', value: {
        action: 'stop_turn', session_id: record.sessionId, root_id: record.rootId,
        lark_app_id: record.larkAppId, chat_id: record.chatId, reply_card_turn_id: record.turnId,
        ...(record.dispatchAttempt !== undefined ? { reply_card_attempt: record.dispatchAttempt } : {}),
      } }],
    }] }] });
  }
  if (compactRuntime) {
    card.body.padding = '8px 12px';
    card.body.vertical_spacing = '4px';
    const controls = card.body.elements.find(element => element.element_id === 'botmux_turn_control_0') as any;
    card.body.elements = card.body.elements.filter(element => element !== controls
      && (record.progress.length > 0 || !element.element_id?.startsWith('botmux_turn_progress_')));
    card.body.elements.push({ tag: 'column_set', element_id: 'botmux_reply_actions', flex_mode: 'none',
      horizontal_spacing: '8px', vertical_align: 'center', columns: [
        // Reuse the visible chrome text as the purpose-marker carrier so the
        // marker stamper does not append an otherwise empty Markdown row.
        { tag: 'column', width: 'weighted', weight: 1, vertical_align: 'center', elements: [{ tag: 'markdown', element_id: 'botmux_reply_footer',
          text_size: 'notation', content: `<font color='grey'>${liveLine ?? (en ? 'Working…' : '正在处理…')}</font>` }] },
        ...(controls?.columns ?? []),
      ] } as any);
  }
  // Feedback becomes clickable after runtime settlement, avoiding a feedback
  // callback racing with the last status PATCH.
  if (!terminal) card.body.elements = stripFeedbackElements(card.body.elements);
  let embeddedAskRange: { start: number; count: number } | undefined;
  const mountPendingAsk = (includeI18n: boolean) => {
    if (embeddedAskRange) {
      card.body.elements.splice(embeddedAskRange.start, embeddedAskRange.count);
    }
    if (!includeI18n) {
      for (const element of card.body.elements as Array<Record<string, any>>) {
        if (element.element_id === 'botmux_turn_status' || element.element_id === 'botmux_turn_control') {
          delete element.i18n_content;
        }
      }
    }
    // Built last so it gets what the rest of the card leaves of Feishu's element limit
    // (two spare for the purpose marker carrier). It sits right under the status line.
    const renderedAsk = buildTurnReplyAskElements(pendingAsks[0], presentation.locale,
      ASK_CARD_ELEMENT_LIMIT - 2 - countCardElements(card), includeI18n);
    const askElements = storedFooterFor.has(pendingAsks[0].ask.askId) && record.lastCard
      ? restoreStoredAskFooter(renderedAsk, record.lastCard, record.asks?.length === 1, includeI18n) : renderedAsk;
    const start = card.body.elements[0]?.element_id === 'botmux_turn_status' ? 1 : 0;
    card.body.elements.splice(start, 0, ...askElements);
    embeddedAskRange = { start, count: askElements.length };
  };
  if (pendingAsks.length) {
    mountPendingAsk(true);
    const config = card.config as Record<string, any>;
    card.config = { ...config, style: { ...config.style, color: { ...config.style?.color, ...ASK_CARD_COLORS } } } as unknown as typeof card.config;
  }
  // Stamp before sizing so the publisher budget includes the footer carrier.
  const purpose = record.finalCard || pendingAsks.length ? 'turn-message' : 'runtime';
  const serialize = () => markGroupContextCardPurpose(JSON.stringify(card), purpose);
  const fitsCardBudget = (candidate: string) => turnReplyCardRequestBytes(candidate, record.chatId) <= TURN_REPLY_CARD_MAX_BYTES;
  // Drop embedded ask `i18n_content` before truncating activity or overflowing 30KB.
  if (pendingAsks.length && !fitsCardBudget(serialize())) {
    mountPendingAsk(false);
  }
  const fullProcessSnapshot = setProcessPreview
    ? { content: process.map(entry => entry.content).join('\n'), shownTools: process.filter(entry => entry.kind === 'tool').length }
    : undefined;
  const fitProcessToCardBudget = (): string => {
    let current = serialize();
    if (!setProcessPreview || fitsCardBudget(current)) return current;
    const notice = en ? 'Card size limit reached. Some activity has been truncated; recent entries are shown.'
      : '卡片内容超出容量，部分执行过程已截断，保留最近记录。';
    setProcessPreview({ content: notice, shownTools: 0 });
    current = serialize();
    let budget = TURN_REPLY_CARD_MAX_BYTES - turnReplyCardRequestBytes(current, record.chatId) - processTextBytes('\n\n');
    while (budget > 0) {
      setProcessPreview(processPreview(process, budget, notice));
      current = serialize();
      const excess = turnReplyCardRequestBytes(current, record.chatId) - TURN_REPLY_CARD_MAX_BYTES;
      if (excess <= 0) break;
      budget -= excess;
      // Leave a notice even if the answer/controls consume all available space.
      // The store handles an oversized final answer with its existing file path.
      setProcessPreview({ content: notice, shownTools: 0 });
      if (budget <= 0) current = serialize();
    }
    return current;
  };
  let serialized: string;
  const hasTaskProgress = !!presentation.taskProgress && !pendingAsks.length;
  const nextStepWanted = !!record.nextStep && terminal && record.phase === 'completed' && !pendingAsks.length;
  const recapWanted = !!record.recap && terminal && record.phase === 'completed' && !pendingAsks.length;
  if (hasTaskProgress) {
    const autoCollapse = terminal && !!record.finalCard && isTaskProgressSettled(presentation.taskProgress!);
    const anchorIndex = card.body.elements.findIndex(element =>
      element.element_id === 'botmux_turn_process' || element.element_id === 'botmux_turn_usage'
      || element.element_id === 'botmux_turn_control_0' || element.element_id === 'botmux_feedback'
      || element.element_id === 'botmux_reply_footer' || element.element_id === 'botmux_reply_actions');
    const insertAt = anchorIndex < 0 ? card.body.elements.length : anchorIndex;
    const turnEnd = terminal ? (record.phase === 'completed' ? {} : { label: phaseLabels[record.phase] }) : undefined;
    const codexSummary = presentation.codexSummary && !terminal && !record.finalCard;

    // Optional next-step/recap chrome keeps its existing priority over the plan.
    // Fit the activity panel first for that chrome, then let plan candidates use
    // the remaining budget. A plan that cannot fit is omitted, not the chrome.
    serialized = fitProcessToCardBudget();
    if (nextStepWanted) {
      const footerIndex = card.body.elements.findIndex(element =>
        element.element_id === 'botmux_feedback' || element.element_id === 'botmux_reply_footer'
        || element.element_id === 'botmux_reply_actions');
      const index = footerIndex < 0 ? card.body.elements.length : footerIndex;
      card.body.elements.splice(index, 0, buildNextStepElement(record.nextStep!, presentation.locale));
      serialized = fitProcessToCardBudget();
      if (!fitsCardBudget(serialized)) {
        card.body.elements.splice(index, 1);
        serialized = fitProcessToCardBudget();
      }
    }
    if (recapWanted) {
      const recapAnchorIndex = card.body.elements.findIndex(element =>
        element.element_id === NEXT_STEP_ELEMENT_ID || element.element_id === 'botmux_feedback'
        || element.element_id === 'botmux_reply_footer' || element.element_id === 'botmux_reply_actions');
      const index = recapAnchorIndex < 0 ? card.body.elements.length : recapAnchorIndex;
      card.body.elements.splice(index, 0, buildRecapElement(record.recap!.markdown, presentation.locale));
      serialized = fitProcessToCardBudget();
      if (!fitsCardBudget(serialized)) {
        card.body.elements.splice(index, 1);
        serialized = fitProcessToCardBudget();
      }
    }

    // Size the visible task progress before trimming the collapsed activity panel
    // so a large tool log does not starve out the live plan, while degrading to a
    // compact summary (and eventually dropping) so the answer itself never overflows.
    const planCandidates: Array<() => Array<Record<string, unknown>>> = [
      () => buildTaskProgressElements(presentation.taskProgress!, {
        elementId: TASK_PROGRESS_TURN_ELEMENT_ID,
        collapsed: autoCollapse,
        turnEnd,
        codexSummary,
        includeLeadingDivider: !autoCollapse && insertAt > 0,
        locale: presentation.locale,
      }),
      ...(!autoCollapse && codexSummary ? [() => buildTaskProgressElements(presentation.taskProgress!, {
        elementId: TASK_PROGRESS_TURN_ELEMENT_ID,
        collapsed: false,
        turnEnd,
        codexSummary: false,
        includeLeadingDivider: insertAt > 0,
        locale: presentation.locale,
      })] : []),
      () => buildTaskProgressElements(presentation.taskProgress!, {
        elementId: TASK_PROGRESS_TURN_ELEMENT_ID,
        collapsed: autoCollapse,
        compact: true,
        turnEnd,
        includeLeadingDivider: false,
        locale: presentation.locale,
      }),
    ];
    let fitted: string | undefined;
    for (const buildCandidate of planCandidates) {
      const planElements = buildCandidate();
      if (planElements.length === 0) break;
      if (setProcessPreview && fullProcessSnapshot) setProcessPreview(fullProcessSnapshot);
      card.body.elements.splice(insertAt, 0, ...(planElements as any));
      const candidate = fitProcessToCardBudget();
      if (fitsCardBudget(candidate)) {
        fitted = candidate;
        break;
      }
      card.body.elements.splice(insertAt, planElements.length);
    }
    if (fitted) {
      serialized = fitted;
    } else {
      if (setProcessPreview && fullProcessSnapshot) setProcessPreview(fullProcessSnapshot);
      serialized = fitProcessToCardBudget();
    }
  } else {
    serialized = fitProcessToCardBudget();
    // The next-step row is optional chrome, added last: it goes on only when the
    // card as already fitted still fits with it. It never shortens the activity
    // panel and never pushes the answer itself into an overflow attachment.
    if (nextStepWanted) {
      const footerIndex = card.body.elements.findIndex(element =>
        element.element_id === 'botmux_feedback' || element.element_id === 'botmux_reply_footer'
        || element.element_id === 'botmux_reply_actions');
      const index = footerIndex < 0 ? card.body.elements.length : footerIndex;
      card.body.elements.splice(index, 0, buildNextStepElement(record.nextStep!, presentation.locale));
      const withRow = serialize();
      if (turnReplyCardRequestBytes(withRow, record.chatId) <= TURN_REPLY_CARD_MAX_BYTES) {
        serialized = withRow;
      } else {
        card.body.elements.splice(index, 1);
        serialized = serialize();
      }
    }
    // The collapsed「本轮回顾」panel goes above that row (or the footer) on the
    // same terms, after it: when space runs short the row keeps its place.
    if (recapWanted) {
      const recapAnchorIndex = card.body.elements.findIndex(element =>
        element.element_id === NEXT_STEP_ELEMENT_ID || element.element_id === 'botmux_feedback'
        || element.element_id === 'botmux_reply_footer' || element.element_id === 'botmux_reply_actions');
      const index = recapAnchorIndex < 0 ? card.body.elements.length : recapAnchorIndex;
      card.body.elements.splice(index, 0, buildRecapElement(record.recap!.markdown, presentation.locale));
      const withPanel = serialize();
      if (turnReplyCardRequestBytes(withPanel, record.chatId) <= TURN_REPLY_CARD_MAX_BYTES) {
        serialized = withPanel;
      } else {
        card.body.elements.splice(index, 1);
        serialized = serialize();
      }
    }
  }
  // Actionable chrome (recap, next step) belongs directly under the answer;
  // keep the collapsed activity log below it instead of between them.
  const processIndex = card.body.elements.findIndex(element => element.element_id === 'botmux_turn_process');
  const chromeIndex = card.body.elements.reduce((last, element, index) =>
    element.element_id === NEXT_STEP_ELEMENT_ID || element.element_id === TURN_RECAP_ELEMENT_ID ? index : last, -1);
  if (processIndex >= 0 && chromeIndex > processIndex) {
    const [panel] = card.body.elements.splice(processIndex, 1);
    const targetChrome = card.body.elements.reduce((last, element, index) =>
      element.element_id === NEXT_STEP_ELEMENT_ID || element.element_id === TURN_RECAP_ELEMENT_ID ? index : last, -1);
    card.body.elements.splice(targetChrome + 1, 0, panel);
    serialized = serialize();
  }
  return serialized;
}

/** Put the task-progress block of an already published card onto its re-rendered
 * copy, which must not have one yet. Once the turn is over the live checklist may
 * belong to a later one, so the block is carried over instead of being read again. */
export function keepPublishedTaskProgress(rendered: string, published: string | undefined): string {
  if (!published) return rendered;
  try {
    const before = JSON.parse(published).body.elements as Array<{ element_id?: string }>;
    const progress = before.filter(element => isTaskProgressElementId(element.element_id));
    const card = JSON.parse(rendered);
    const elements = card.body.elements as Array<{ element_id?: string }>;
    if (!progress.length) return rendered;
    // Same place as before: ahead of the first element that followed it and still exists.
    const followers = before.slice(before.indexOf(progress.at(-1)!) + 1).map(element => element.element_id).filter(Boolean);
    // The unified card renders recap/next-step ahead of the collapsed activity
    // panel, and a later render may add chrome the old snapshot lacked. Anchor
    // the carried plan before that chrome too, or it would land below it.
    const anchors = new Set([...followers, NEXT_STEP_ELEMENT_ID, TURN_RECAP_ELEMENT_ID]);
    const index = elements.findIndex(element => element.element_id && anchors.has(element.element_id));
    elements.splice(index < 0 ? elements.length : index, 0, ...progress);
    return JSON.stringify(card);
  } catch {
    return rendered;
  }
}

export function replyCardPresentation(
  config: Pick<BotConfig, 'cotEnabled' | 'thinkingCardToolResult' | 'replyCardShowTools' | 'noCotChats'
    | 'hiddenStreamingCardButtons' | 'replyFooterEnabled' | 'replyFooterModel' | 'replyFooterEffortSource' | 'brand'>,
  chatId: string,
): Pick<TurnReplyCardPresentation, 'showProcess' | 'showTools' | 'showToolResults' | 'canStop' | 'showModelInfo' | 'showEffortSource' | 'larkBrand'> {
  return {
    showProcess: config.cotEnabled !== false && !config.noCotChats?.includes(chatId),
    showTools: config.replyCardShowTools !== false,
    showToolResults: config.thinkingCardToolResult !== false,
    canStop: !config.hiddenStreamingCardButtons?.includes('stop'),
    showModelInfo: resolveReplyFooterPolicy(config).model,
    showEffortSource: resolveReplyFooterPolicy(config).effortSource,
    larkBrand: normalizeBrand(config.brand),
  };
}
