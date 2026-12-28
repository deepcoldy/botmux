// 话题内任务与子会话进度概要（嵌入飞书 Card 2.0 流式卡与统一回复卡）。
//
// 视觉约束（对齐用户审阅结论）：
//   1. 保持极简、人类易读、低认知负担：不使用彩色底板容器、不刷 Emoji、中文不加删除线。
//   2. 整块至多 1 个 <text_tag> 胶囊表达汇总进度（如「进行中 · 2/4」）。
//   3. 步骤超过 6 步时自动折叠前序连续已完成项（「✓ 已完成前 N 步」），超长或乱序
//      清单在窗口之外折叠非活跃区间，始终保留当前执行中（或失败）的步骤与准确计数。
//   4. 子话题 / 原生 Subagent 使用「├─ / └─」层级缩进，子话题支持点击直达飞书话题。
//   5. 统一回复卡终态且全部完成时自动收起为 1 行灰底 collapsible_panel（expanded: false）。
import {
  isTaskProgressChildSettled,
  isTaskProgressSettled,
  type SessionTaskProgressSnapshot,
  type TaskProgressChildItem,
} from '../../services/session-task-progress.js';
import { redactLocalEndpointSpans, sanitizeLocalAddressText } from './local-address-policy.js';
import type { OpenTodos, TodoItem } from '../../services/todo-state.js';
import { repairCardStrongPunctuation } from './card-strong-punctuation.js';
import { stripCardMarkdownImages } from './md-card.js';
import { neutralizeLarkAtTags } from '../../services/send-policy.js';
import { toolActivityLabel, type ToolActivity } from '../../services/task-progress-activity.js';

import {
  TASK_PROGRESS_TURN_ELEMENT_ID,
  TASK_PROGRESS_STREAM_ELEMENT_ID,
} from './task-progress-element-id.js';

// Re-exported so existing importers (and tests) keep importing the ids and
// predicate from the renderer module; the dependency-free home is
// task-progress-element-id.ts for the low-level text extractors.
export * from './task-progress-element-id.js';

const MAX_INLINE_STEPS_BEFORE_FOLD = 6;
const MAX_INLINE_WINDOW_STEPS = 8;
const MAX_EXTRA_SURFACED_STEPS = 2;
const COMPACT_TODO_TEXT_MAX_CHARS = 80;
const COMPACT_MAX_CHILDREN = 2;

function cleanSummaryProse(raw: string): string {
  const prose = stripCardMarkdownImages(raw.replace(/```[\s\S]*?(?:```|$)/g, ' ')
    .replace(/!\[[^\]\n]*\]\([^\n)]*\)/g, ' ')
    .replace(/<at\b[^>]*>[\s\S]*?<\/at>/gi, ' ').replace(/<[^>]*>/g, ' '));
  return sanitizeLocalAddressText(redactLocalEndpointSpans(prose, '…'))
    .replace(/\s+/g, ' ').trim();
}

/** Plain text only. The only prose inputs are plan labels and public updates,
 * never thinking, command arguments, tool output or the original prompt. */
export function codexProgressSummary(todos: OpenTodos | null | undefined, notes: readonly string[], en: boolean): string | undefined {
  const line = (raw: string) => {
    const text = cleanSummaryProse(raw);
    const chars = Array.from(text);
    return chars.length > 80 ? chars.slice(0, 79).join('') + '…' : text;
  };
  if (todos?.total) {
    const rows: string[] = [];
    for (const status of ['completed', 'in_progress', 'pending'] as const) {
      const items = todos.items.filter(item => item.status === status);
      const chosen = status === 'completed' ? items.slice(-2) : items.slice(0, status === 'in_progress' ? 2 : 1);
      for (const item of chosen) {
        const label = line(item.text);
        if (!label) continue;
        const icon = item.failed ? '✕' : status === 'completed' ? '✓' : status === 'in_progress' ? '▶' : '○';
        rows.push(`${icon} ${label}`);
      }
    }
    if (rows.length) return [`${en ? 'Plan · completed' : '本轮计划 · 已完成'} ${todos.done}/${todos.total}`, ...rows].join('\n');
  }
  // A reminder may have only one public update. Live cards already have a
  // separate latest-update view for this case.
  if (notes.length === 1) return line(notes[0]!) || undefined;
  const rows = summarizeUpdates(notes, en);
  if (rows.length) return [en ? 'Task summary' : '任务总结', ...rows.map(row => `${row.label} · ${row.text}`)].join('\n');
}

/** Keep the label in a separate column so only fixed text is ever Markdown. */
export function buildCodexSummaryElements(notes: readonly string[], en: boolean, elementId: string, tool?: ToolActivity, paused = false) {
  const rows = summarizeUpdates(notes, en, tool, paused);
  if (!rows.length) return [];
  const id = `${elementId}_summary`;
  return [
    ...(rows.length > 1 ? [{ tag: 'markdown', element_id: id, content: en ? '**Task summary**' : '**任务总结**' }] : []),
    ...rows.map(({ label, color, text }, index) => ({
      tag: 'column_set', element_id: `${id}_${index}`, flex_mode: 'none', horizontal_spacing: 'small',
      columns: [
        { tag: 'column', width: 'auto', vertical_align: 'top', elements: [
          { tag: 'markdown', content: `<font color='${color}'>${label}</font>` },
        ] },
        { tag: 'column', width: 'weighted', weight: 1, vertical_align: 'top', elements: [
          { tag: 'div', text: { tag: 'plain_text', content: text } },
        ] },
      ],
    })),
  ];
}

type SummaryKind = 'blocker' | 'waiting' | 'current' | 'result' | 'next' | 'snapshot' | 'neutral' | 'cancel-waiting' | 'ignored';

interface SummaryClause {
  display: string;
  prose: string;
  delimiter: string;
  connector: string;
  contrastive: boolean;
}

interface SummaryWaiting {
  target: string;
  text: string;
}

interface ClassifiedSummaryClause {
  kind: SummaryKind;
  display: string;
  prose: string;
  waiting?: SummaryWaiting;
  currentDisplay?: string;
}

interface SummaryUnit {
  kind: Exclude<SummaryKind, 'neutral' | 'ignored'>;
  display: string;
  prose: string;
  connector?: string;
  contrastive?: boolean;
  /** Atomic outcomes apply state transitions before result rows are coalesced. */
  atomicResults?: SummaryUnit[];
  /** Current activities likewise resolve independently before display joining. */
  atomicCurrents?: SummaryUnit[];
  /** Blocker clauses resolve current independently before display coalescing. */
  atomicBlockers?: SummaryUnit[];
  delimiter?: string;
  waiting?: SummaryWaiting;
}

const SUMMARY_CLAUSE_MAX_CHARS = 60;
const SUMMARY_ACTION_RE = /^(?:(?:下一步|接下来|随后)(?:我?会)?|我会|I['’]ll\b|I\s+will\b|will\b|next\b)[，,:：\s]*(.+)/i;
const SUMMARY_ONGOING_VERB = '(?:构建|打包|编译|运行|测试|部署|检查|校验|验证|安装|下载|上传|审查|评审|分析|排查|修复|执行|处理|同步|合并|回读|发布|启动|重试)';
const SUMMARY_ONGOING_ACTION = '(?:检查|核对|查看|排查|修复|修改|调整|更新|实现|添加|新增|删除|移除|运行|执行|测试|验证|构建|编译|打包|部署|提交|推送|合入|发布|回滚|重启|安装|配置|查询|补查|确认|对照|分析|定位|复现|写|整理|生成|保存|同步|合并|回读|审查|评审|下载|上传|查|处理|等)';
const SUMMARY_EN_ACTIVITY = 'running|checking|testing|verifying|reviewing|investigating|building|deploying|analyzing|inspecting|searching|editing|implementing|fixing|updating|writing|creating|adding|removing|deleting|merging|pushing|committing|preparing|reading|looking|working on';

/** Sentence boundaries while keeping punctuation inside inline code untouched. */
function splitSummarySentences(text: string): string[] {
  const out: string[] = [];
  let start = 0;
  let inCode = false;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i]!;
    if (ch === '`') { inCode = !inCode; continue; }
    if (inCode) continue;
    const next = text[i + 1] ?? '';
    if ('。！？；;!?'.includes(ch) || (ch === '.' && (next === '' || /\s/.test(next)))) {
      const piece = text.slice(start, i + 1).trim();
      if (piece) out.push(piece);
      start = i + 1;
    }
  }
  const tail = text.slice(start).trim();
  if (tail) out.push(tail);
  return out;
}

function prepareSummaryClause(raw: string): { display: string; prose: string } | undefined {
  let part = raw.trim().replace(/^[-•*]\s*/, '').replace(/\*\*/g, '')
    .replace(/[。；;！!.]+$/u, '').trim();
  part = part.replace(new RegExp(`^(?:我(?=已|正在|仍在|还在|继续|在${SUMMARY_ONGOING_ACTION})|I(?:['’]m| am| have)?\\s+)`, 'i'), '')
    .replace(/^(我会|正在|接下来我会|下一步会)?(?:使用|用|通过)\s*`[^`]+`\s*(?=\S)/u, '$1')
    .trim().replace(/\s+…$/, '');
  if (!part) return undefined;
  const display = part.replace(/`/g, '').replace(/\s+/g, ' ').trim();
  const prose = part.replace(/`[^`]*`/g, ' ').replace(/\s+/g, ' ').trim();
  return display && prose ? { display, prose } : undefined;
}

function isIndependentStatusClause(text: string): boolean {
  const prose = text.trim();
  if (!prose) return false;
  return isFutureOrPlanning(prose) || reportsBlocker(prose) || reportsResult(prose)
    || leadingCurrentDisplay(prose, prose) !== undefined || extractWaiting(prose) !== undefined;
}

/** Split at commas/enumeration commas outside inline code, keeping the original
 * separator for re-joining same-category clauses. Contrastive connectors are
 * removed from the right clause so "本地已通过，但 CI 仍然超时" keeps the real
 * blocker text instead of the whole sentence. */
function splitSummaryClauses(sentence: string): SummaryClause[] {
  const raw: Array<{ text: string; delimiter: string; connector: string; contrastive: boolean }> = [];
  let buffer = '';
  let inCode = false;
  let delimiter = '';
  let connector = '';
  let contrastive = false;
  const push = () => {
    const text = buffer.trim();
    if (text) raw.push({ text, delimiter, connector, contrastive });
    buffer = '';
  };
  for (let i = 0; i < sentence.length; i++) {
    const ch = sentence[i]!;
    if (ch === '`') { inCode = !inCode; buffer += ch; continue; }
    if (inCode) { buffer += ch; continue; }
    let nextDelimiter: string | undefined;
    let nextContrastive = false;
    let wordSkip = 0;
    if (ch === '，' || ch === ',' || ch === '、') {
      // Keep thousands separators intact ("1,000 tests") instead of treating
      // the comma as a clause boundary.
      if (ch === ',' && /\d/.test(sentence[i - 1] ?? '') && /\d/.test(sentence[i + 1] ?? '')) {
        buffer += ch;
        continue;
      }
      nextDelimiter = ch === ',' ? ', ' : ch;
    } else if (ch === '但' && sentence[i - 1] !== '不' && sentence[i - 1] !== '非') {
      nextDelimiter = '，';
      nextContrastive = true;
    } else if ((ch === 'b' || ch === 'B') && (i === 0 || /\s/.test(sentence[i - 1]!))) {
      const but = sentence.slice(i).match(/^but\b[,]?\s*/i);
      if (but) {
        nextDelimiter = ', ';
        nextContrastive = true;
        wordSkip = but[0].length;
      }
    } else if ((ch === 'a' || ch === 'A') && (i === 0 || /\s/.test(sentence[i - 1]!))) {
      // Split English coordination before a new subject/action phase, not
      // inside noun phrases such as "A and B passed".
      const candidate = sentence.slice(i).match(/^and\s+/);
      const and = candidate && isIndependentStatusClause(buffer)
        && isIndependentStatusClause(sentence.slice(i + candidate[0].length)) ? candidate : undefined;
      if (and) {
        nextDelimiter = ' and ';
        wordSkip = and[0].length;
      }
    }
    if (!nextDelimiter) { buffer += ch; continue; }
    push();
    delimiter = nextDelimiter;
    contrastive = nextContrastive;
    const boundaryStart = i;
    let j = i + (wordSkip || 1);
    if (ch === '但' && sentence[j] === '是') j++;
    while (j < sentence.length && /\s/.test(sentence[j]!)) j++;
    if (!contrastive && !wordSkip) {
      const rest = sentence.slice(j);
      const zh = rest.match(/^(?:但是|但|不过|然而|可是)\s*/);
      const en = rest.match(/^(?:but|however|though|yet)\b[,]?\s*/i);
      if (zh || en) {
        contrastive = true;
        j += (zh ?? en)![0].length;
      }
    }
    connector = sentence.slice(boundaryStart, j);
    i = j - 1;
  }
  push();
  return raw.flatMap(segment => {
    const prepared = prepareSummaryClause(segment.text);
    if (!prepared) return [];
    return [{ ...prepared, delimiter: segment.delimiter, connector: segment.connector, contrastive: segment.contrastive }];
  });
}

function hasFutureIntent(text: string): boolean {
  // Only explicit future modals are strong enough to override an observed
  // outcome. Narrative words such as 后续/随后 can describe past events.
  return /(?:我?会|将要|将会|即将|(?<!已)将|打算|计划(?!已))/.test(text)
    || /\b(?:will|shall|going to|plan(?:s|ning)? to|intend to)\b/i.test(text);
}

function hasObservedOutcome(text: string): boolean {
  return /(?:通过|成功|完成|结束|恢复|解决|修复|合入|就绪|失败|超时|报错|错误|异常|中断|停了)/.test(text)
    || /\b(?:passed|failed|completed|complete|finished|ended|resolved|recovered|fixed|merged|succeeded|done|ready|timed out|deployed)\b/i.test(text);
}

/** Hypothetical/conditional/temporal predicates are never observations. Keep the
 * check sentence-wide so "如果测试通过，我会发布" cannot leak a next step.
 * A temporal clause can still describe an observed outcome ("After the fix,
 * CI passed"); only future intent or a sentence without an outcome is filtered. */
function isConditionalSentence(text: string): boolean {
  if (/[?？]|如果|假如|假设|是否|可能|也许|^若|倘若|如若|要是|一旦|只要/.test(text)) return true;
  if (/\b(?:if|unless|whether|may|might|would)\b/i.test(text) || /\bcould\b(?!\s+not\b)/i.test(text)) return true;
  const temporalMatch = /^(?:once|after|before|when|until|as soon as)\b/i.exec(text)
    ?? /[,;]\s*(?:once|after|before|when|until|as soon as)\b/i.exec(text);
  if (temporalMatch) {
    if (hasFutureIntent(text)) {
      const observedMain = temporalMatch.index === 0 ? text.split(/[,;]/, 1)[0]! : '';
      if (!hasObservedOutcome(observedMain)) return true;
    }
    if (!hasObservedOutcome(text)) return true;
  }
  const zhTemporal = /(?:^|[,，、\s])(?:通过|完成|结束|保存|回读|修复|合并|部署|构建|测试|打[包完])(?:之?后|以后)\s*(?:$|[,，、\s]|我?会|再|就|将|按|去|把|并|来|则|告诉|告知|说明|通知|回)/.test(text);
  if (zhTemporal && (hasFutureIntent(text) || !hasObservedOutcome(text))) return true;
  if (/(?:^|[,，、\s])(?:等|等待|等到)[^，,。；;]{1,30}(?:之?后|以后|再|才)/.test(text)) return true;
  return false;
}

function isFutureOrPlanning(text: string): boolean {
  if (/将会|将要|即将/.test(text)
    || /(?<!已)将(?:在[^，,。；;!?！？]{0,10})?(?:完成|成功|通过|结束|合入|部署|更新|恢复|解决|修复|构建|运行|发布|开始|进行)/.test(text)
    || /(?:预计|预期|有望)(?:会|将|要)?(?:在[^，,。；;!?！？]{0,10})?(?:完成|成功|通过|结束|合入|部署|更新|恢复|解决|修复|构建|运行|发布|开始|进行)/.test(text)
    || /会(?:完成|成功|通过|结束|合入|部署|更新|恢复|解决|修复|构建|运行|发布)/.test(text)) return true;
  if (/^(?:计划|准备)/.test(text) && /已|通过了|成功|完成|失败|结束|恢复|解决|合入|就绪/.test(text)) return false;
  if (/\bplan to\b[^.]*\b(?:failed|passed|completed|complete|deployed|approved|finished|ended)\b/i.test(text)) return false;
  return /^(?:准备|计划|将要|将|预计|稍后|待(?:会儿?)?|打算)/.test(text)
    || /^后续(?:我?会|将要|将会|即将|将|准备|计划|预计|打算)/.test(text)
    || /\b(?:will|shall|going to|plan(?:s|ning)? to|intend to)\b/i.test(text);
}

function isCancelWaiting(prose: string): boolean {
  return /^(?:我?不再|无需|不用|不必|停止|已不再)(?:再)?(?:等待|等|等候)/.test(prose);
}

function extractWaiting(prose: string): SummaryWaiting | undefined {
  const normalized = prose.replace(/^我(?=(?:还|仍|已经?)?(?:在等|等待|等候))/, '');
  const dependency = normalized.match(/^(?:(.{1,20}?)(?:进程)?(?:也?在运行|已启动)[，,]\s*|([^，,]{1,20}?)(?=还在等|仍在等))?(?:仍|还|已经?)?(?:在等|等待|等候)\s*([^，,。；;!?！？]{1,32}?)(?:了)?$/u)
    ?? normalized.match(/^(?:正在|正)(?:等(?:待)?|等待)\s*([^，,。；;!?！？]{1,32}?)(?:了)?$/u)
    ?? normalized.match(/^(?:(?:I|we|they|it)(?:['’](?:m|re)|\s+(?:am|is|are))?\s+)?(?:(?:still|currently|now)\s+)?waiting for ([^.,;!?]{1,32})$/i);
  if (!dependency) return;
  if (/不再|无需|不用|没在|已解决|已恢复|已合入|已通过|已批准|已就绪/.test(prose)) return;
  const target = (dependency[3] ?? dependency[1] ?? dependency[2])?.trim();
  if (!target) return;
  const text = [dependency[1], dependency[2], dependency[3]].map(part => part?.trim()).filter(Boolean).join(' · ') || target;
  return { target, text };
}

function isCountSnapshot(prose: string): boolean {
  return /^(?:GitHub 上)?(?:(?:还|仍)?(?:有|需|剩)|剩余)\s*\d+\s*(?:个|条|项)?\s*(?:PR|请求|测试|任务|检查|用例)?\s*(?:开着|未合入|未完成|排队中|在排队|待处理|在运行|进行中)$/i.test(prose)
    || /^\d+\s+(?:PRs?|pull requests?|checks?|jobs?|tests?)\s+(?:are |remain |still )?(?:open|queued|pending|running|remaining|left)$/i.test(prose);
}

function compactAction(text: string): string {
  const action = text.replace(/^(?:用|使用|通过)\s*(?:GitHub CLI|gh|命令行|终端)\s*(?=[\u4e00-\u9fff])/i, '')
    .replace(/^(?:补查|核对|检查|查询)(?:插件|工具)(?:未|没有)(?:汇总|返回|覆盖)的/, '核对');
  if (Array.from(action).length <= 24) return action;
  // Keep a complete action, never a clipped sentence or part of a condition.
  const first = action.split(/[，,]\s*(?=区分|确认|核对|再|然后|随后)/, 1)[0]!;
  return Array.from(first).length <= 24 ? first : '';
}

const ZH_ENGINEERING_VERB_RE = /(?:检查|核对|查看|排查|修复|修改|调整|更新|实现|添加|新增|删除|移除|运行|执行|测试|验证|构建|编译|打包|部署|提交|推送|合入|发布|回滚|重启|安装|配置|查询|补查|确认|对照|分析|定位|复现|写|整理|生成|保存|同步|合并|回读)/;
const ZH_ACTION_AFTER_META_RE = /(?:检查|核对|查看|排查|修复|修改|调整|更新|实现|添加|新增|删除|移除|运行|执行|构建|编译|打包|部署|提交|推送|合入|发布|回滚|重启|安装|配置|查询|补查|确认|对照|分析|定位|复现|写|整理|生成|保存|同步|合并|回读)/;
const ZH_META_VERB_RE = /(?:说明|解释|告知|告诉|汇报|通知|提醒|回复|总结|描述)/;
const ZH_REPORTING_OBJECT_RE = /(?:把|将)[^，,。；;]*?(?:分开|逐一|详细|简单)?\s*(?:说明|解释|告知|告诉|汇报|通知|提醒|回复|总结|描述)(?:一下|清楚|明白)?(?:了)?$/;
const EN_ENGINEERING_VERB_RE = /\b(?:check|verify|inspect|review|fix|update|write|edit|create|delete|remove|run|test|build|compile|deploy|commit|push|merge|release|install|configure|search|query|compare|confirm|analy[sz]e|locate|reproduce|save|sync|read)\b/i;
const EN_ACTION_AFTER_META_RE = /\b(?:and|then|also)\s+(?:check|verify|inspect|review|fix|update|write|edit|create|delete|remove|run|test|build|compile|deploy|commit|push|merge|release|install|configure|search|query|compare|confirm|analy[sz]e|locate|reproduce|save|sync|read)\b/i;
const EN_META_VERB_RE = /\b(?:explain|clarify|tell|inform|report|summari[sz]e|mention|describe)\b/i;

function isMetaAction(prose: string): boolean {
  const zhMeta = ZH_META_VERB_RE.exec(prose);
  if (zhMeta) {
    const before = prose.slice(0, zhMeta.index);
    const after = prose.slice(zhMeta.index + zhMeta[0].length);
    // "把测试结果分开说明" names the object of reporting; "测试" there is
    // not an engineering action performed in the clause. Require the
    // reporting verb to close the clause so "说明文档更新" stays an action.
    const reportingObject = ZH_REPORTING_OBJECT_RE.test(prose);
    const coordinatedAction = new RegExp(`(?:并(?:且)?|然后|再|同时|进而|且|随后)\\s*(?:${ZH_ENGINEERING_VERB_RE.source})`).test(after);
    // "我会将说明文档更新" / "解释失败原因并修复问题": a trailing or
    // coordinated engineering verb makes the clause an action, not reporting.
    const trailingAction = new RegExp(`(?:${ZH_ACTION_AFTER_META_RE.source})(?:一下|好|完|完毕)?(?:了)?$|(?:${ZH_ACTION_AFTER_META_RE.source})(?:为|成|到|至)[^，,。；;]{0,8}$`).test(after);
    if (reportingObject) return true;
    if (!ZH_ENGINEERING_VERB_RE.test(before) && !coordinatedAction && !trailingAction) return true;
  }
  const enMeta = EN_META_VERB_RE.exec(prose);
  if (enMeta) {
    const before = prose.slice(0, enMeta.index);
    const after = prose.slice(enMeta.index + enMeta[0].length);
    if (!EN_ENGINEERING_VERB_RE.test(before) && !EN_ACTION_AFTER_META_RE.test(after)) return true;
  }
  return false;
}

function hasNegatedRunningSuffix(text: string): boolean {
  return new RegExp(`(?:未曾|尚未|不再|已经?不|没有|未|没|不)(?:在跑|在运行|在运行中|在?${SUMMARY_ONGOING_VERB}中)$`).test(text);
}

function leadingCurrentDisplay(display: string, prose: string): string | undefined {
  if (/^(?:当前|目前)?(?:正在|仍在|还在|继续)(?:失败|超时|报错|错误|异常|中断|停了)(?:中)?$/.test(prose)) return undefined;
  if (/^(?:当前|目前)?(?:正在|仍在|还在|继续)/.test(prose)) {
    return display.replace(/^(?:当前|目前)?(?:正在|仍在|还在|继续)\s*/, '').trim() || display;
  }
  if (new RegExp(`^(?:当前|目前)?在${SUMMARY_ONGOING_ACTION}`).test(prose)) {
    return display.replace(/^(?:当前|目前)?在\s*/, '').trim() || display;
  }
  if (new RegExp(`(?:正在|仍在|还在|继续)(?:${SUMMARY_ONGOING_VERB}|跑)`).test(prose)) return display;
  if (/(?:在跑|在运行)$/.test(prose) && !hasNegatedRunningSuffix(prose)) return display;
  if (new RegExp(`^(?:${SUMMARY_EN_ACTIVITY})\\b`, 'i').test(prose)) return display;
  if (new RegExp(`\\b(?:I\\s+am|I['’]m|we\\s+are|we['’]re|it['’]s|it\\s+is|are|is)\\s+(?:now\\s+|still\\s+)?(?:${SUMMARY_EN_ACTIVITY})\\b`, 'i').test(prose)) {
    const stripped = display.replace(/^(?:I\s+am|I['’]m|we\s+are|we['’]re|it['’]s|it\s+is)\s+/i, '').trim();
    return stripped || display;
  }
  return undefined;
}

function ongoingActivityDisplay(display: string, prose: string): string | undefined {
  if (/(?<![未没尚还])已(?:经)?(?:开始|启动|发起|触发|进入|着手)(?!的)/.test(prose)) return display;
  if (new RegExp(`${SUMMARY_ONGOING_VERB}中$`).test(prose) && !hasNegatedRunningSuffix(prose)) return display;
  if (/(?:进程)?也?在运行$|在跑$/.test(prose) && !hasNegatedRunningSuffix(prose)) return display;
  return undefined;
}

function hasTerminalOutcomeAfterStart(text: string): boolean {
  const start = /(?<![未没尚还])已(?:经)?(?:开始|启动|发起|触发|进入|着手)/.exec(text);
  if (!start) return false;
  const tail = text.slice(start.index + start[0].length);
  // Only a terminal predicate can override started activity. Failure words in
  // the object of 排查/修复 do not turn that ongoing work into a blocker.
  const direct = /^(?:通过|成功|完成|结束|恢复|解决|合入|就绪|失败|超时|报错|错误|异常|中断|停了|passed|failed|completed|complete|finished|ended|resolved|recovered|fixed|merged|succeeded|done|ready|timed out)/i;
  const coordinated = /(?:并(?:且)?|而且|同时|随后|然后|且|但(?:是)?|不过|\bbut\b)\s*(?:(?:最终|终于|已(?:经)?|现在|目前|取得|获得|顺利|未能|没能|没有|未|没)\s*)*(?:通过|成功|完成|结束|恢复|解决|合入|就绪|失败|超时|报错|错误|异常|中断|停了|passed|failed|completed|complete|finished|ended|resolved|recovered|fixed|merged|succeeded|done|ready|timed out)/i;
  return direct.test(tail) || coordinated.test(tail);
}

function classifySummaryClause(prepared: { display: string; prose: string }): ClassifiedSummaryClause {
  const { display, prose } = prepared;
  if (Array.from(display).length > SUMMARY_CLAUSE_MAX_CHARS || display.includes('…')) return { kind: 'ignored', display, prose };
  if (isCancelWaiting(prose)) return { kind: 'cancel-waiting', display, prose };
  if (isCountSnapshot(prose)) return { kind: 'snapshot', display, prose };
  const waiting = extractWaiting(prose);
  if (waiting) return { kind: 'waiting', display: waiting.text, prose, waiting };
  if (/^随后/.test(prose)) {
    if (reportsBlocker(prose)) return { kind: 'blocker', display, prose };
    if (reportsResult(prose)) return { kind: 'result', display, prose };
  }
  const action = display.match(SUMMARY_ACTION_RE);
  if (action) {
    const actionProse = action[1]!.replace(/^(?:I\s+will|I['’]ll|we\s+will|we['’]ll|I\s+am\s+going\s+to|I['’]m\s+going\s+to)\b\s*/i, '');
    if (isMetaAction(prose)) return { kind: 'ignored', display, prose };
    const compact = compactAction(actionProse);
    return compact ? { kind: 'next', display: compact, prose } : { kind: 'ignored', display, prose };
  }
  const current = leadingCurrentDisplay(display, prose);
  if (current !== undefined) return { kind: 'current', display, prose, currentDisplay: current };
  const ongoing = ongoingActivityDisplay(display, prose);
  // "started and succeeded" states a terminal outcome after the start marker;
  // every other explicit ongoing form stays current even if its object names
  // a failure or a fixed build.
  if (ongoing !== undefined && !hasTerminalOutcomeAfterStart(prose)) {
    return { kind: 'current', display, prose, currentDisplay: ongoing };
  }
  if (reportsBlocker(prose)) return { kind: 'blocker', display, prose };
  if (reportsResult(prose)) return { kind: 'result', display, prose };
  return { kind: 'neutral', display, prose };
}

/** Extract stated outcomes across updates. Only the newest update can say
 * what is still blocked, in progress or planned. Do not carry stale intent
 * forward, infer completion from activity, or shorten a claim mid-sentence.
 *
 * Clause-level state updates: split sentences/clauses first, classify each
 * clause by verb/aspect (ongoing vs completed, condition vs fact, meta speech
 * vs action), then merge adjacent clauses of the same category with their
 * original punctuation. This keeps mixed updates such as "远端 Checklist
 * 已通过、前端包已开始构建" in the right rows instead of flattening them into
 * one "结果" line. */
function summarizeUpdates(updates: readonly string[], en: boolean, tool?: ToolActivity, paused = false) {
  const notes = updates.slice(-5).map(cleanSummaryProse);
  const results = new Set<string>();
  let blocker = '', current = '', next = '';
  let currentUnits: Array<{ display: string; prose: string; key: string; identity: string; delimiter?: string }> = [];
  let waiting: SummaryWaiting | undefined;
  let freshResult = false;

  const syncCurrent = () => {
    current = currentUnits.map((unit, index) =>
      (index === 0 ? '' : unit.delimiter || (en ? ', ' : '，')) + unit.display).join('');
  };
  const upsertCurrent = (unit: SummaryUnit) => {
    const key = extractActivitySubject(unit.prose) || extractTerminalSubject(unit.prose) || normalizeSubjectKey(unit.display);
    const identity = activityIdentity(unit);
    const entry = { display: unit.display, prose: unit.prose, key, identity, delimiter: unit.delimiter };
    const index = currentUnits.findIndex(existing => identity === existing.identity);
    if (index >= 0) currentUnits[index] = entry;
    else currentUnits.push(entry);
    syncCurrent();
  };
  const resolveCurrent = (prose: string, display: string) => {
    if (extractTerminalSubject(prose || display) === '') {
      // A genuinely subjectless outcome settles only the most recent activity.
      if (currentUnits.length) currentUnits = currentUnits.slice(0, -1);
    } else {
      currentUnits = currentUnits.filter(unit =>
        !currentResolvedByOutcome(unit.identity, unit.key, prose, display));
    }
    syncCurrent();
  };

  const applyUnit = (unit: SummaryUnit, latest: boolean) => {
    if (unit.kind === 'snapshot') {
      if (latest) {
        freshResult = true;
        results.add(unit.display.replace(/^GitHub 上/, ''));
      }
      return;
    }
    if (!latest) {
      if (unit.kind === 'result') results.add(unit.display);
      return;
    }
    switch (unit.kind) {
      case 'cancel-waiting':
        waiting = undefined;
        break;
      case 'waiting':
        waiting = unit.waiting;
        break;
      case 'next':
        if (!next && unit.display) next = unit.display;
        break;
      case 'current':
        for (const activity of unit.atomicCurrents ?? [unit]) upsertCurrent(activity);
        break;
      case 'blocker':
        blocker = mergeBlockerDisplay(blocker, unit.display, unit.prose, unit.connector, !!unit.contrastive, en);
        for (const failure of unit.atomicBlockers ?? [unit]) resolveCurrent(failure.prose, failure.display);
        break;
      case 'result': {
        freshResult = true;
        for (const outcome of unit.atomicResults ?? [unit]) {
          const resolvedWait = waiting && resolvesWait(outcome.prose, waiting.target);
          if (resolvedWait) waiting = undefined;
          blocker = resolveBlockerText(blocker, outcome.prose, en);
          resolveCurrent(outcome.prose, outcome.display);
        }
        results.add(unit.display);
        break;
      }
    }
  };

  for (const [index, note] of notes.entries()) {
    const latest = index === notes.length - 1;
    for (const rawSentence of splitSummarySentences(note)) {
      const sentence = rawSentence.trim().replace(/^[-•*]\s*/, '').replace(/[。；;！!.]+$/u, '').replace(/\*\*/g, '');
      if (!sentence) continue;
      const sentenceProse = sentence.replace(/`[^`]*`/g, ' ').replace(/\s+/g, ' ').trim();
      if (!sentenceProse || isConditionalSentence(sentenceProse)) continue;
      const sentenceWaiting = extractWaiting(sentenceProse);
      if (sentenceWaiting) {
        applyUnit({ kind: 'waiting', display: sentenceWaiting.text, prose: sentenceProse, waiting: sentenceWaiting }, latest);
        continue;
      }

      const units: SummaryUnit[] = [];
      let pendingNeutral = '';
      let pendingNeutralProse = '';
      for (const clause of splitSummaryClauses(sentence)) {
        const prepared = { display: clause.display, prose: clause.prose };
        const baseClassified = classifySummaryClause(prepared);
        if (baseClassified.kind === 'ignored') continue;
        // Waiting resolution is a protocol of its own, not a subset of the
        // display-oriented result classifier. Accept every subject/terminal
        // shape recognized by resolvesWait, including a bare "文档通过".
        const classified: ClassifiedSummaryClause = latest && waiting
          && baseClassified.kind !== 'waiting' && baseClassified.kind !== 'cancel-waiting'
          && resolvesWait(prepared.prose, waiting.target)
          ? { kind: 'result' as const, display: prepared.display, prose: prepared.prose }
          : baseClassified;
        if (classified.kind === 'ignored') continue;
        if (classified.kind === 'neutral') {
          if (isFutureOrPlanning(prepared.prose)) continue;
          const prev = units.at(-1);
          if (prev && prev.kind !== 'next' && prev.kind !== 'cancel-waiting' && !clause.contrastive
            && Array.from(prev.display + clause.delimiter + prepared.display).length <= SUMMARY_CLAUSE_MAX_CHARS) {
            prev.display += clause.delimiter + prepared.display;
            prev.prose = `${prev.prose} ${prepared.prose}`.trim();
            const atomic = prev.kind === 'current'
              ? prev.atomicCurrents?.at(-1)
              : prev.kind === 'result' ? prev.atomicResults?.at(-1) : undefined;
            if (atomic) {
              atomic.display += clause.delimiter + prepared.display;
            }
          } else if (!units.length) {
            pendingNeutral = pendingNeutral ? pendingNeutral + clause.delimiter + prepared.display : prepared.display;
            pendingNeutralProse = pendingNeutralProse ? `${pendingNeutralProse} ${prepared.prose}` : prepared.prose;
          }
          continue;
        }

        let unit: SummaryUnit = {
          kind: classified.kind,
          display: classified.kind === 'current' ? (classified.currentDisplay ?? prepared.display) : classified.display,
          prose: prepared.prose,
          connector: clause.connector,
          contrastive: clause.contrastive,
          delimiter: clause.delimiter,
          waiting: classified.waiting,
        };
        if (pendingNeutral && unit.kind !== 'next' && unit.kind !== 'cancel-waiting'
          && Array.from(pendingNeutral + clause.delimiter + unit.display).length <= SUMMARY_CLAUSE_MAX_CHARS) {
          unit.display = pendingNeutral + clause.delimiter + unit.display;
          unit.prose = `${pendingNeutralProse} ${unit.prose}`.trim();
        }
        pendingNeutral = '';
        pendingNeutralProse = '';
        if (unit.kind === 'waiting' && latest) waiting = unit.waiting;
        if (unit.kind === 'result') unit.atomicResults = [{ ...unit, prose: classified.prose }];
        if (unit.kind === 'current') unit.atomicCurrents = [{ ...unit, prose: classified.prose }];
        if (unit.kind === 'blocker') unit.atomicBlockers = [{ ...unit, prose: classified.prose }];

        const prev = units.at(-1);
        // "CI 没有通过，仍在超时": the trailing ongoing state belongs to the
        // same unresolved blocker; keeping it together avoids a fabricated
        // new current row that reads like a separate activity.
        if (prev?.kind === 'blocker' && unit.kind === 'current' && !clause.contrastive
          && /^(?:仍在|还在|仍然|依然)/.test(prepared.display)
          && Array.from(prev.display + clause.delimiter + prepared.display).length <= SUMMARY_CLAUSE_MAX_CHARS) {
          prev.display += clause.delimiter + prepared.display;
          prev.prose = `${prev.prose} ${prepared.prose}`.trim();
          continue;
        }
        if (prev && prev.kind === unit.kind && !clause.contrastive
          && unit.kind !== 'next' && unit.kind !== 'waiting' && unit.kind !== 'cancel-waiting' && unit.kind !== 'snapshot'
          && Array.from(prev.display + clause.delimiter + unit.display).length <= SUMMARY_CLAUSE_MAX_CHARS) {
          if (unit.kind === 'result') {
            prev.atomicResults = [...(prev.atomicResults ?? []), ...(unit.atomicResults ?? [])];
          }
          if (unit.kind === 'current') {
            prev.atomicCurrents = [...(prev.atomicCurrents ?? []), ...(unit.atomicCurrents ?? [])];
          }
          if (unit.kind === 'blocker') {
            prev.atomicBlockers = [...(prev.atomicBlockers ?? []), ...(unit.atomicBlockers ?? [])];
          }
          prev.display += clause.delimiter + unit.display;
          prev.prose = `${prev.prose} ${unit.prose}`.trim();
          continue;
        }
        units.push(unit);
      }
      for (const unit of units) applyUnit(unit, latest);
    }
  }
  current = paused ? '' : toolActivityLabel(tool, en) ?? current;
  if (!blocker && !waiting && !current && !next && !freshResult && !(paused && results.size)) return [];
  const rows = [];
  const facts = [...results].slice(-2);
  if (blocker) rows.push({ label: en ? '⚠ Blocked' : '⚠ 阻碍', color: 'orange', text: blocker });
  else if (waiting) rows.push({ label: en ? '○ Waiting' : '○ 等待', color: 'orange', text: waiting.text });
  if (current) rows.push({ label: en ? '▶ Now' : '▶ 当前', color: 'blue', text: current });
  if (facts.length) rows.push({ label: en ? '✓ Results' : '✓ 结果', color: 'green', text: facts.join(en ? ' / ' : '、') });
  if (next && next !== current && !results.has(next)) rows.push({ label: en ? '○ Next' : '○ 下一步', color: 'grey', text: next });
  return rows;
}

// A resolved problem can precede a different, live failure. Keep the reverse
// order intact so “首次失败，重跑已通过” does not revive the initial failure.
function reportsNoRecurrence(text: string): boolean {
  if (/\b(?:should|would|could|might|may|will|shall|expected|likely|unlikely|predicted|forecasted|anticipated|going to)\b/i.test(text)) return false;
  if (/超时|失败|异常|报错|错误|故障|问题/.test(text)
    && /(?:没(?:有)?|未|不)(?:再(?:次)?)?(?:出现|复现|发生|超时|失败|报错)/.test(text)) return true;
  if (/\bno (?:more|further) (?:timeouts?|failures?|errors?|issues?|problems?)\b/i.test(text)) return true;
  return /\b(?:no longer|not (?:seen|reproduced|occurring) again|never (?:reproduced|recurred))\b/i.test(text)
    && /\b(?:timeout|failure|error|issue|problem|test|build|check)s?\b/i.test(text);
}

function resolvesWait(text: string, target: string): boolean {
  const normalize = (value: string) => value.trim().toLowerCase().replace(/^(?:the|an?)\s+/, '');
  const expected = normalize(target);
  if (/^(?:批准|审批|授权|approval|permission|review|评审)$/i.test(expected)) {
    if (/\bnot\s+(?:approved|granted)\b|未(?:批准|授权)|拒绝/i.test(text)) return false;
    const approval = text.match(/^(.+?)\s+(?:(?:is|are|was|were|has been|have been)\s+)?(?:approved|granted)$/i);
    if (approval && expected === normalize(approval[1]!)) return true;
    const zhApproval = text.match(/已(?:获(?:得)?|通过)?(批准|审批|授权)$/u);
    if (zhApproval && expected === normalize(zhApproval[1]!)) return true;
  }

  // Keep an explicit outcome in the match: a PR passing review isn't a merge.
  const zh = text.match(/^(.+?)\s*已(?:经)?(?:全部)?(通过|成功|合入|完成|就绪|恢复|解决|结束)了?$/u)
    ?? text.match(/^(.+?)\s*(?:均|都|全部)?(通过|成功|合入|完成|就绪|恢复|解决|结束)了?$/u);
  if (zh) {
    const subject = normalize(zh[1]!);
    return expected === subject || expected === subject + zh[2] || expected === subject + ' ' + zh[2];
  }
  const en = text.match(/^(.+?)\s+(?:(?:has been|have been|is|are|was|were|has|have)\s+)?(?:now\s+)?(?:completed|complete|finished|ended|succeeded|merged|done|passed|ready|resolved|recovered)$/i);
  return !!en && expected === normalize(en[1]!);
}

function canonicalResolutionSubject(raw: string): string {
  return raw.trim().toLowerCase()
    .replace(/^(?:the|an?)\s+/, '')
    .replace(/^(?:after|once|before|when|until)\b[^,，;]{0,40}[,，]\s*/i, '')
    .replace(/^(?:已经?|现在|目前|刚刚|终于)\s*/, '')
    .replace(/^(?:(?:修复|重跑|复跑|重试|重新运行|重新部署)后\s*)+/, '')
    .replace(/^(?:重新|再次|再度)\s*/, '')
    .replace(/(?:\s+(?:has|have|had|was|were|is|are|now))+\s*$/, '')
    .replace(/\s+(?:also|too)$/i, '')
    .replace(/(?:全都|全部|均|也|都|同样|仍然|依然|没|未|被)$/u, '')
    .trim();
}

function normalizeSubjectKey(value: string): string {
  return value.toLowerCase()
    .replace(/^(?:the|an?)\s+/, '')
    .replace(/^(?:我|我们|i|we|they|it|he|she)\s+/, '')
    .replace(/^(?:远端|本地|当前|目前|现在|刚刚|终于|已经?|正在|仍在|还在|继续|在)\s*/, '')
    .replace(/^(?:全部|所有|全量|整个)\s*/u, '')
    .replace(/^all(?:\s+the)?\s+/i, '')
    .replace(/(?:重试|重跑|复跑|重新运行|重新部署|rerun|re-run|retry)$/i, 'retry')
    .replace(/[\s，,。；;：:、]+/g, '')
    .trim();
}

function subjectActionParts(value: string): { key: string; base: string; action: string } {
  const key = normalizeSubjectKey(value);
  const action = key.match(/(?:构建|部署|测试|检查|校验|验证|编译|打包|合并|回读|下载|上传|安装|运行)$/u)?.[0] ?? '';
  return { key, base: action ? key.slice(0, -action.length) : key, action };
}

function subjectsMatch(left: string, right: string): boolean {
  const a = subjectActionParts(left);
  const b = subjectActionParts(right);
  if (!a.key || !b.key) return false;
  if (a.key === b.key) return true;
  // Only equate a bare subject with that same subject plus an action. Two
  // different actions on one subject ("CI 测试" vs "CI 部署") never match.
  if (a.action && !b.action) return a.base === b.key;
  if (!a.action && b.action) return a.key === b.base;
  return false;
}

function extractActivitySubject(text: string): string {
  const value = text.trim();
  const zhStarted = value.match(/^(.{0,40}?)已(?:经)?(?:开始|启动|发起|触发|进入|着手)([\u4e00-\u9fa5A-Za-z0-9_#.\- ]{0,24})$/u);
  if (zhStarted) {
    if (!zhStarted[1]?.trim() && zhStarted[2]) {
      const verbObject = zhStarted[2].match(new RegExp(`^(?:${SUMMARY_ONGOING_ACTION})([\\u4e00-\\u9fa5A-Za-z0-9_#.\\- ]{1,40})$`));
      if (verbObject?.[1]?.trim()) return normalizeSubjectKey(verbObject[1]);
    }
    const subject = zhStarted[1]?.trim() || zhStarted[2]?.trim();
    if (subject) return normalizeSubjectKey(subject);
  }
  const zhPrefix = value.match(/^(.{1,24}?)(?:正在|仍在|还在|继续)(?:运行|跑|检查|核对|查看|验证|测试|构建|部署|排查|修复|处理|执行)?/);
  if (zhPrefix?.[1]?.trim()) {
    const subject = normalizeSubjectKey(zhPrefix[1]);
    if (subject) return subject;
  }
  const zhRunning = value.match(/^(.{1,24}?)(?:进程)?(?:也?在运行|在跑)$/);
  if (zhRunning?.[1]?.trim()) return normalizeSubjectKey(zhRunning[1]);
  const zhMiddle = value.match(/^(.{1,24}?)中$/);
  if (zhMiddle?.[1]?.trim()) return normalizeSubjectKey(zhMiddle[1]);
  const zhLeading = value.replace(/^(?:当前|目前)?(?:正在|仍在|还在|继续)\s*/, '');
  const zhObject = zhLeading.match(new RegExp(`^(?:在)?(?:${SUMMARY_ONGOING_ACTION})([\\u4e00-\\u9fa5A-Za-z0-9_#.\\- ]{1,24})$`));
  if (zhObject?.[1]?.trim()) return normalizeSubjectKey(zhObject[1]);
  const zhRunObject = zhLeading.match(/^(?:在)?跑([\u4e00-\u9fa5A-Za-z0-9_#.\- ]{1,24})$/);
  if (zhRunObject?.[1]?.trim()) return normalizeSubjectKey(zhRunObject[1]);
  const zhAction = zhLeading.match(new RegExp(`^(?:在)?(${SUMMARY_ONGOING_ACTION})`));
  if (zhAction?.[1]) return normalizeSubjectKey(zhAction[1]);

  const enSubject = value.match(new RegExp(`^(.{1,40}?)\\s+(?:is|are|was|were)\\s+(?:now\\s+|still\\s+)?(?:${SUMMARY_EN_ACTIVITY})\\b`, 'i'));
  if (enSubject?.[1]?.trim() && !/^(?:i|we|they|it|he|she)$/i.test(enSubject[1].trim())) {
    return normalizeSubjectKey(enSubject[1]);
  }
  const enLeading = value.replace(/^(?:i|we|they|it|he|she)(?:\s+(?:am|are|is|was|were)|['’](?:m|re|s))?\s+/i, '');
  const enObject = enLeading.match(new RegExp(`^(?:${SUMMARY_EN_ACTIVITY})\\s+(.{1,40})$`, 'i'));
  if (enObject?.[1]?.trim()) {
    const object = enObject[1].trim().replace(/^(?:on|at|for|into|over|under|about|around|through)\s+/i, '');
    return normalizeSubjectKey(object);
  }
  const enGerund = enLeading.match(new RegExp(`^(${SUMMARY_EN_ACTIVITY})\\b`, 'i'));
  if (enGerund?.[1]) return normalizeSubjectKey(enGerund[1].replace(/ing$/i, ''));
  return '';
}

function extractActivityAction(text: string): string {
  const value = text.trim();
  const started = value.match(/^(.{0,40}?)已(?:经)?(?:开始|启动|发起|触发|进入|着手)([\u4e00-\u9fa5A-Za-z0-9_#.\- ]{0,24})$/u);
  if (started) {
    return started[2]?.match(new RegExp(`^(${SUMMARY_ONGOING_ACTION})`))?.[1] ?? '';
  }
  const embedded = value.match(/(?:正在|仍在|还在|继续)(运行|跑|检查|核对|查看|验证|测试|构建|部署|排查|修复|处理|执行)/);
  if (embedded && (embedded.index ?? 0) > 0) return embedded[1]!;
  const leading = value.replace(/^(?:当前|目前)?(?:正在|仍在|还在|继续)\s*/, '');
  const zh = leading.match(new RegExp(`^(${SUMMARY_ONGOING_ACTION})`));
  if (zh?.[1]) return zh[1];
  const enLeading = leading.replace(/^(?:i|we|they|it|he|she)(?:\s+(?:am|are|is|was|were)|['’](?:m|re|s))?\s+/i, '');
  const en = enLeading.match(new RegExp(`^(${SUMMARY_EN_ACTIVITY})\\b`, 'i'));
  return en?.[1]?.toLowerCase().replace(/ing$/i, '') ?? '';
}

function activityIdentity(unit: SummaryUnit): string {
  const subject = extractActivitySubject(unit.prose) || normalizeSubjectKey(unit.display);
  const action = extractActivityAction(unit.prose);
  return action ? normalizeSubjectKey(subject + action) : subject;
}

function extractTerminalSubject(text: string): string | undefined {
  const zhDone = text.match(/^(.*?)已(?:经)?(?:全部|重新)?(?:恢复|解决|修复|通过|成功|完成|合入|就绪|结束)/u);
  const zhSuffix = zhDone ? undefined
    : text.match(/^(.*?)(?:均|都|全部|重新|再次|终于)?(?:通过|成功|恢复|解决|修复|就绪|完成|结束)(?:了)?$/u);
  const zhFailure = text.match(/^(.*?)(?:没有通过|未通过|未完成|失败|超时|报错|错误|异常|故障|问题|中断|停了|停住(?:了)?|停止|不可用|不正常|受阻|拒绝)(?:了)?$/u);
  if (zhDone) {
    const before = zhDone[1]!.trim();
    const object = text.slice(zhDone[0].length).replace(/^了/, '').trim();
    // "已完成部署" has an object and is not a subjectless generic recovery;
    // only an actually empty remainder ("已成功", "已全部通过") is generic.
    return canonicalResolutionSubject(before || object);
  }
  const zh = zhSuffix ?? zhFailure;
  if (zh?.[1] !== undefined) return canonicalResolutionSubject(zh[1]);
  if (/^(?:(?:it|this|that)\s+)?(?:(?:was|is)\s+)?(?:(?:now|finally|successfully)\s+)?(?:recovered|resolved|fixed|passed|did pass|succeeded|completed|complete|finished|ended|merged|deployed|done|ready)$/i.test(text.trim())) return '';
  const en = text.match(/^(.*?)\s+(?:(?:has|have|had|did|is|was|are|were)\s+)?(?:now\s+)?(?:not\s+pass(?:ing|ed)?|failing|recovered|resolved|fixed|passed|did pass|succeeded|completed|complete|finished|ended|merged|deployed|done|ready|failed|timed out|stopped|interrupted|blocked|denied)\b/i);
  return en?.[1] !== undefined ? canonicalResolutionSubject(en[1]) : undefined;
}

function failureRoots(text: string): string[] {
  const roots = new Set<string>();
  for (const word of ['超时', '失败', '异常', '报错', '错误', '故障', '问题']) {
    if (text.includes(word)) roots.add(word);
  }
  for (const match of text.match(/\b(?:timeouts?|timed out|failures?|failed|failing|fails?|errors?|issues?|problems?)\b/gi) ?? []) {
    const lower = match.toLowerCase();
    if (lower.startsWith('timeout') || lower.includes('timed')) roots.add('timeout');
    else if (lower.startsWith('fail')) roots.add('fail');
    else if (lower.startsWith('error')) roots.add('error');
    else if (lower.startsWith('issue')) roots.add('issue');
    else roots.add('problem');
  }
  return [...roots];
}

function cleanNoRecurrenceSubject(raw: string): string {
  let value = raw.trim()
    .replace(/(?:也|都|同样|仍然|还是|再次)+$/u, '').trim();
  value = value.replace(/(?:超时|失败|异常|报错|错误|故障|问题|中断)$/u, '').trim()
    .replace(/的$/u, '').trim();
  value = value.replace(/^(?:there\s+(?:was|were|are|is)|it\s+(?:has|have|is|was))\s+/i, '')
    .replace(/\s+(?:had|have|has|was|were|are|is)$/i, '').trim();
  return canonicalResolutionSubject(value);
}

function extractNoRecurrence(text: string): { subject: string; roots: string[] } | undefined {
  if (!reportsNoRecurrence(text)) return undefined;
  let raw = '';
  const zh = text.match(/^(.*?)(?:没(?:有)?|未|不)(?:再(?:次)?)?(?:出现|复现|发生|超时|失败|报错)(?:了)?$/)
    ?? text.match(/^(.*?)(?:没(?:有)?|未|不)(?:再(?:次)?)?(?:出现|复现|发生)(.+)$/);
  if (zh) raw = zh[1] ?? '';
  else {
    const noMore = text.match(/^(.*?)(?:(?:\s+(?:had|have|has|experienced|saw|seen|recorded|reported|observed))\s+|\s+)?no\s+(?:more|further)\s+(?:timeouts?|failures?|errors?|issues?|problems?)\b(.*)$/i);
    if (noMore) {
      raw = noMore[1] ?? '';
      const trailing = noMore[2]?.trim() ?? '';
      if (trailing) {
        const observed = trailing.match(/^(?:(?:were|was|are|is|had|have|has)\s+)?(?:occurred|observed|seen|recorded|reported)\b(.*)$/i);
        if (!observed) return undefined;
        const rest = observed[1]?.trim() ?? '';
        if (rest) {
          const scope = rest.match(/^(?:in|within|for)\s+(.+)$/i);
          if (!scope) return undefined;
          raw = scope[1] ?? '';
        }
      }
    } else {
      const en = text.match(/^(.*?)(?:\s+(?:is|are|was|were|has|have|had)\b)?\s+no longer\b/i)
        ?? text.match(/^(.*?)(?:\s+(?:is|are|was|were|has|have|had))?\s+not\s+(?:seen|reproduced|occurring)\s+again\b/i)
        ?? text.match(/^(.*?)\s+never\s+(?:reproduced|recurred)\b/i);
      if (!en) return undefined;
      raw = en[1] ?? '';
    }
  }
  return { subject: cleanNoRecurrenceSubject(raw), roots: failureRoots(text) };
}

function blockerSegmentSubject(segment: string): string {
  if (/^(?:权限不足|无权|只有读权限|未授权)/.test(segment)) return '权限';
  if (/^需要.*授权/.test(segment)) return '授权';
  if (/^等待.*批准/.test(segment)) return '批准';
  const raw = extractTerminalSubject(segment) ?? extractActivitySubject(segment) ?? '';
  const key = normalizeSubjectKey(raw);
  if (!key || /^(?:超时|失败|异常|报错|错误|故障|问题|中断|停止)$/.test(key)) return '';
  return raw;
}

function blockerSegmentResolved(segment: string, result: string, inheritedSubject = ''): boolean {
  const noRecurrence = extractNoRecurrence(result);
  if (noRecurrence) {
    const segmentRoots = failureRoots(segment);
    if (!segmentRoots.length || !noRecurrence.roots.some(root => segmentRoots.includes(root))) return false;
    if (!noRecurrence.subject) return true;
    const segmentSubject = blockerSegmentSubject(segment);
    return (!!segmentSubject && subjectsMatch(noRecurrence.subject, segmentSubject))
      || (!!inheritedSubject && subjectsMatch(noRecurrence.subject, inheritedSubject));
  }
  const permissionBlocker = /^(?:权限不足|无权|只有读权限|未授权)/.test(segment)
    || /\b(?:permission|access)\b[^.]*\b(?:denied|required|missing|insufficient)\b/i.test(segment);
  if (permissionBlocker && /(?:权限|授权|批准|审批).{0,6}(?:已)?(?:恢复|授予|批准)|\b(?:permission|access)\s+(?:granted|approved|restored|recovered)\b/i.test(result)) {
    return true;
  }
  const subject = extractTerminalSubject(result);
  if (subject === undefined) return false;
  if (!subject) return true;
  if (/^(?:重跑|复跑|重试|rerun|retry|re-run)$/.test(subject)) return true;
  const retryBase = subject.replace(/(?:重试|重跑|复跑|重新运行|重新部署|rerun|re-run|retry)$/i, '').trim();
  const segmentSubject = blockerSegmentSubject(segment);
  if (retryBase && retryBase !== subject) {
    return (!!segmentSubject && subjectsMatch(retryBase, segmentSubject))
      || subjectsMatch(retryBase, segment);
  }
  return (!!segmentSubject && subjectsMatch(subject, segmentSubject))
    || subjectsMatch(subject, segment)
    || (!!inheritedSubject && subjectsMatch(subject, inheritedSubject));
}

function splitEnglishFailureAnd(segment: string): string[] {
  if (!/\band\b/i.test(segment)) return [segment];
  const parts = segment.split(/\s+and\s+/i);
  return parts.length > 1 && parts.every(part => reportsBlocker(part)) ? parts : [segment];
}

function splitBlockerSegments(blocker: string): string[] {
  return blocker
    .split(/\s*(?:，|(?<!\d),(?!\d)|、|；|;|但是|但|不过|然而|可是|并且|而且|以及|同时|且)\s*/u)
    .flatMap(segment => segment.split(/\s+(?:but|however|yet)\b[,]?\s+/i))
    .flatMap(splitEnglishFailureAnd)
    .map(segment => segment.trim().replace(/^(?:but|however|yet)\b[,]?\s*/i, '').trim())
    .filter(Boolean);
}

function resolveBlockerText(blocker: string, result: string, en: boolean): string {
  if (!blocker) return '';
  const segments = splitBlockerSegments(blocker);
  if (segments.length <= 1) {
    return blockerSegmentResolved(blocker, result) ? '' : blocker;
  }
  const remaining: string[] = [];
  let inheritedSubject = '';
  for (const segment of segments) {
    const causal = /^(?:因为|由于)/.test(segment);
    const ownSubject = causal ? '' : blockerSegmentSubject(segment);
    const effectiveInherited = causal ? inheritedSubject : ownSubject ? '' : inheritedSubject;
    if (!blockerSegmentResolved(segment, result, effectiveInherited)) remaining.push(segment);
    if (ownSubject) inheritedSubject = ownSubject;
  }
  return remaining.length === segments.length ? blocker : remaining.join(en ? ', ' : '，');
}

function mergeBlockerDisplay(
  existing: string,
  addition: string,
  prose: string,
  connector: string | undefined,
  contrastive: boolean,
  en: boolean,
): string {
  if (!existing) return addition;
  if (existing === addition) return existing;
  const nextSubject = blockerSegmentSubject(prose || addition);
  const nextRoots = failureRoots(prose || addition);
  const parts = splitBlockerSegments(existing);
  if (nextSubject) {
    const matched = parts.findIndex(part => {
      const subject = blockerSegmentSubject(part);
      const partRoots = failureRoots(part);
      const sameFailure = (nextRoots.length === 0 && partRoots.length === 0)
        || nextRoots.some(root => partRoots.includes(root));
      return sameFailure && !!subject && subjectsMatch(subject, nextSubject);
    });
    if (matched >= 0) {
      if (parts.length === 1) return addition;
      parts[matched] = addition;
      return parts.join(en ? ', ' : '，');
    }
  } else if (!parts.some(part => blockerSegmentSubject(part))) {
    return addition;
  }
  let separator = connector ?? '';
  if (!separator) separator = contrastive ? (en ? ', but ' : '，但') : (en ? ', ' : '，');
  if (/^[A-Za-z]/.test(separator)) separator = ` ${separator}`;
  return existing + separator + addition;
}

function currentResolvedByOutcome(currentIdentity: string, currentKey: string, outcomeProse: string, outcomeDisplay: string): boolean {
  const outcomeKey = extractTerminalSubject(outcomeProse || outcomeDisplay);
  if (outcomeKey === undefined || outcomeKey === '') return false;
  if (currentKey && normalizeSubjectKey(currentKey) === normalizeSubjectKey(outcomeKey)) return true;
  if (currentIdentity && subjectsMatch(currentIdentity, outcomeKey)) return true;
  const outcomeAction = subjectActionParts(outcomeKey);
  if (!outcomeAction.base && outcomeAction.action) {
    return subjectActionParts(currentIdentity).action === outcomeAction.action;
  }
  return false;
}

function hasObservedClosure(text: string): boolean {
  const closure = /已(?:经)?(?:全部|重新|均|都)*(?:关闭|取消|归档|完成|结束|解决|恢复|停止|通过|成功|合入|就绪)/.exec(text);
  if (!closure) return false;
  const prefix = text.slice(0, closure.index);
  if (/后/.test(prefix) && /失败|超时|报错|错误|异常|故障|\b(?:failed|timed out|blocked|denied)\b/i.test(prefix)) return false;
  const tail = text.slice(closure.index + closure[0].length)
    .replace(/(?:无|没有|未发现|未见|不再|没再|未再|已无)(?:任何|明显)?(?:发现)?(?:失败|超时|报错|错误|异常|故障)/g, '');
  return !/失败|超时|报错|错误|异常|故障|未能|没能|未通过|没有通过|未完成|中断|\b(?:failed|timed out|blocked|denied)\b/i.test(tail);
}

function reportsBlocker(text: string): boolean {
  if (isFutureOrPlanning(text)) return false;
  if (hasObservedClosure(text)) return false;
  const failure = /\b(?:not pass(?:ing|ed)?|failed to)\b/i.exec(text);
  if (failure) return !/\b(?:now (?:passes|passing)|recovered|resolved|fixed|passed|succeeded|completed)\b/i.test(text.slice(failure.index + failure[0].length));
  if (reportsNoRecurrence(text) || hasObservedClosure(text)
    || /排除|避免|不再|\b(?:no|not|resolved|fixed|recovered|passed)\b/i.test(text)) return false;
  if (/(?:还没|尚未|仍未|没有|没|未)(?:能|全部)?(?:解决|修复|恢复|通过|完成|就绪)/.test(text)) return true;
  if (/没有|并未/.test(text)) return false;
  return /被.*拒绝|受阻|卡在|权限不足|无权|只有读权限|未授权|需要.*授权|等待.*批准|(?:仍在|还在|继续|正在)(?:失败|超时|报错|错误|异常|中断)(?:中)?|未通过|失败|超时|不正常|不可用|\b(blocked|denied|failed|timed out|waiting for)\b/i.test(text)
    || /(?:测试|构建|检查|流水线|任务|执行)(?:在.+)?(?:停了|停住了|中断了)$/.test(text);
}

function reportsResult(text: string): boolean {
  if (isFutureOrPlanning(text)) return false;
  if (hasNegatedRunningSuffix(text)) return false;
  if (reportsNoRecurrence(text) || /没变|未变|未发现|未复现|没有复现|无法复现|没有重复|没有变化/.test(text)
    || /\b(?:could not|couldn't|unable to) reproduce\b/i.test(text)) return true;
  if (hasObservedClosure(text)) return true;
  if (/\bnot\s+(?:completed|complete|deployed|passed|approved|finished|ended|successful|succeeded|done|ready)\b/i.test(text)) return false;
  if (/\bplanned\b[^.]*\b(?:completed|complete|deployed|passed|approved|finished|ended|successful|succeeded|done|ready)\b/i.test(text)) return true;
  if (/\bplan to\b[^.]*\b(?:passed|completed|complete|deployed|approved|finished|ended)\b/i.test(text)) return true;
  if (/未|还没|没有|并未|并非|无法|尚待|留给.{0,8}确认|待确认|待评审|需要(?:全部)?通过|没(?:有|能)?(?:全部|都)?通过|\b(?:not|never|pending|planned|plan to|going to)\b/i.test(text)) return false;
  if (/(?<![未没尚还])已(?:经)?(?:开始|启动|发起|触发|进入|着手)/.test(text) && !hasObservedOutcome(text)) return false;
  if (/^(?:正在|当前正在|目前正在|仍在|还在|继续)/.test(text)) return false;
  if (/已|通过了|(?:测试|复跑|重跑|回归|检查|校验|验证|构建|编译|单测|用例|评审|部署|回读|模拟|合并|CI|checklist|build|tests?|checks?)\s*(?:均|都|全部)?通过(?:了)?$|成功|一致|确认了|发现了|完成了?$|结束了?$|恢复了?$|解决了?$|合入了?$|就绪了?$/i.test(text)) return true;
  return /\b(?:identified|isolated|found|reproduced|resolved|recovered|approved|approval (?:was )?(?:granted|received)|granted|restored|did pass|fixed|implemented|built|tested|passed|verified|validated|confirmed|completed|complete|merged|deployed|saved|updated|pushed|created|deleted|finished|ended|succeeded|cleared|done|ready)\b/i.test(text);
}

const CHILD_LINK_URL_ENCODE_RE = /[()<>\\\s]/g;
const CHILD_LINK_URL_ENCODE_MAP: Record<string, string> = {
  '(': '%28',
  ')': '%29',
  '<': '%3C',
  '>': '%3E',
  '\\': '%5C',
};

/** Allow only http(s) URLs in task-progress child links and percent-encode
 * Markdown link-destination / tag delimiters so a crafted URL cannot break out
 * of `[label](url)` to inject forged links, `<font>`, or `<at id=all>`. */
export function sanitizeChildLinkUrl(raw: string): string | undefined {
  const trimmed = raw.trim();
  if (!trimmed) return undefined;
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return undefined;
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    return undefined;
  }
  return parsed.href.replace(
    CHILD_LINK_URL_ENCODE_RE,
    ch => CHILD_LINK_URL_ENCODE_MAP[ch] ?? encodeURIComponent(ch),
  );
}

function findMatchingBacktickRun(text: string, from: number, length: number): number {
  for (let j = from; j < text.length;) {
    if (text[j] !== '`') {
      j++;
      continue;
    }
    let run = 0;
    while (text[j + run] === '`') run++;
    if (run === length) return j;
    j += run;
  }
  return -1;
}

/** Ensure no backtick run on this line can stay open and swallow subsequent
 * task-progress rows. Complete CommonMark code spans on the line stay intact;
 * a clipped trailing code span (when `closeTrailingRun` is true and no further
 * backticks remain) is closed, while any other unmatched backtick run is
 * backslash-escaped so it renders literally. */
function stabilizeInlineCodeSpans(text: string, closeTrailingRun: boolean): string {
  let out = '';
  for (let i = 0; i < text.length;) {
    const char = text[i]!;
    if (char === '\\' && i + 1 < text.length) {
      out += text.slice(i, i + 2);
      i += 2;
      continue;
    }
    if (char !== '`') {
      out += char;
      i++;
      continue;
    }
    let length = 0;
    while (text[i + length] === '`') length++;
    const closeStart = findMatchingBacktickRun(text, i + length, length);
    if (closeStart !== -1) {
      out += text.slice(i, closeStart + length);
      i = closeStart + length;
      continue;
    }
    if (closeTrailingRun && !text.includes('`', i + length)) {
      out += `${text.slice(i)}${'`'.repeat(length)}`;
      break;
    }
    out += '\\`'.repeat(length);
    i += length;
  }
  return out;
}

function escapeCardInline(raw: string, maxChars?: number): string {
  const cleaned = neutralizeLarkAtTags(
    stripCardMarkdownImages(raw)
      .replace(/\r?\n+/g, ' ')
      .trim(),
  ).replace(/<at(?=\/)/giu, '＜at');
  const clipped = maxChars !== undefined ? clipInlineChars(cleaned, maxChars) : cleaned;
  const bounded = stabilizeInlineCodeSpans(clipped, clipped !== cleaned);
  return bounded
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/~~/g, '\\~\\~')
    .replace(/\[/g, '\\[')
    .replace(/\]/g, '\\]');
}

function escapeLinkLabel(raw: string, maxChars?: number): string {
  return escapeCardInline(raw, maxChars)
    .replace(/\\\[/g, '（')
    .replace(/\\\]/g, '）')
    .replace(/\\+$/, run => '\\'.repeat(run.length * 2));
}

function clipInlineChars(raw: string, maxChars: number): string {
  const chars = Array.from(raw);
  return chars.length > maxChars ? `${chars.slice(0, maxChars - 1).join('')}…` : raw;
}

/** Escape `*` (with any preceding backslashes) and trailing `\` outside valid
 * inline code spans so wrapping the text in `**...**` cannot break the bold
 * closing boundary or leak emphasis across lines. */
function escapeBoldInline(text: string): string {
  let out = '';
  for (let i = 0; i < text.length;) {
    const char = text[i]!;
    if (char === '\\') {
      let bsLen = 0;
      while (text[i + bsLen] === '\\') bsLen++;
      const next = i + bsLen;
      if (next === text.length) {
        out += '\\'.repeat(bsLen * 2);
        i = next;
      } else if (text[next] === '*') {
        out += `${'\\'.repeat(bsLen * 2)}\\*`;
        i = next + 1;
      } else if (bsLen % 2 === 1 && text[next] === '`') {
        out += text.slice(i, next + 1);
        i = next + 1;
      } else {
        out += text.slice(i, next);
        i = next;
      }
      continue;
    }
    if (char === '`') {
      let length = 0;
      while (text[i + length] === '`') length++;
      const closeStart = findMatchingBacktickRun(text, i + length, length);
      if (closeStart !== -1) {
        out += text.slice(i, closeStart + length);
        i = closeStart + length;
        continue;
      }
      out += text.slice(i, i + length);
      i += length;
      continue;
    }
    if (char === '*') {
      out += '\\*';
      i++;
      continue;
    }
    out += char;
    i++;
  }
  return out;
}

function renderTodoRow(item: TodoItem, maxChars?: number): string {
  const text = escapeCardInline(item.text, maxChars);
  if (item.failed) {
    return `<font color='red'>✕</font> <font color='red'>${text}</font>`;
  }
  if (item.status === 'completed') {
    return `<font color='green'>✓</font> <font color='grey'>${text}</font>`;
  }
  if (item.status === 'in_progress') {
    const bolded = repairCardStrongPunctuation(`**${escapeBoldInline(text)}**`);
    return `<font color='blue'>●</font> ${bolded}`;
  }
  return `<font color='grey'>○ ${text}</font>`;
}

function renderFoldedSpan(
  hidden: readonly TodoItem[],
  en: boolean,
  opts?: { allowSingle?: boolean; leading?: boolean },
): string[] {
  if (hidden.length === 0) return [];
  if (hidden.length === 1 && !opts?.allowSingle) {
    return [renderTodoRow(hidden[0]!)];
  }
  const count = hidden.length;
  const unit = count === 1 ? 'step' : 'steps';
  const allCompleted = hidden.every(item => item.status === 'completed' && !item.failed);
  if (allCompleted) {
    if (opts?.leading) {
      return [en
        ? `<font color='grey'>✓ Completed first ${count} ${unit}</font>`
        : `<font color='grey'>✓ 已完成前 ${count} 步</font>`];
    }
    return [en
      ? `<font color='grey'>✓ ${count} completed ${unit}</font>`
      : `<font color='grey'>✓ 已完成 ${count} 步</font>`];
  }
  const hasFailed = hidden.some(item => item.failed);
  if (hasFailed) {
    if (opts?.leading) {
      return [en
        ? `<font color='red'>✕</font> <font color='grey'>${count} earlier ${unit} (with failure)</font>`
        : `<font color='red'>✕</font> <font color='grey'>前序 ${count} 步（含异常）</font>`];
    }
    return [en
      ? `<font color='red'>✕</font> <font color='grey'>${count} more ${unit} (with failure)</font>`
      : `<font color='red'>✕</font> <font color='grey'>另有 ${count} 步（含异常）</font>`];
  }
  if (opts?.leading) {
    return [en
      ? `<font color='grey'>○ ${count} earlier ${unit}</font>`
      : `<font color='grey'>○ 前序 ${count} 步</font>`];
  }
  return [en
    ? `<font color='grey'>○ ${count} more ${unit}</font>`
    : `<font color='grey'>○ 另有 ${count} 步</font>`];
}

function renderTodoLines(items: readonly TodoItem[], en: boolean): string[] {
  if (items.length === 0) return [];
  if (items.length <= MAX_INLINE_STEPS_BEFORE_FOLD) {
    return items.map(item => renderTodoRow(item));
  }
  let leadingDone = 0;
  while (leadingDone < items.length && items[leadingDone]!.status === 'completed' && !items[leadingDone]!.failed) {
    leadingDone++;
  }
  // Fold early completed items when at least 3 are done, keeping 1 immediate completed item for context
  // unless all items are completed (in which case keep the last 2 completed items).
  const keepCompletedContext = leadingDone === items.length ? 2 : 1;
  const leadingFold = leadingDone - keepCompletedContext >= 2 ? leadingDone - keepCompletedContext : 0;
  const lines: string[] = [];
  if (leadingFold > 0) {
    lines.push(...renderFoldedSpan(items.slice(0, leadingFold), en, { leading: true }));
  }
  const tail = items.slice(leadingFold);
  if (tail.length <= MAX_INLINE_WINDOW_STEPS) {
    lines.push(...tail.map(item => renderTodoRow(item)));
    return lines;
  }
  const end = MAX_INLINE_WINDOW_STEPS;
  lines.push(...tail.slice(0, end).map(item => renderTodoRow(item)));
  // Out-of-order plans can leave an early step pending while the active (or failed)
  // step runs beyond the window: surface them below the window and fold hidden
  // spans honestly. A failure stays visible even when active steps are also shown.
  const extraIndices: number[] = [];
  for (let i = end; i < tail.length; i++) {
    if (tail[i]!.status === 'in_progress') {
      extraIndices.push(i);
      if (extraIndices.length >= MAX_EXTRA_SURFACED_STEPS) break;
    }
  }
  const failedIdx = tail.findIndex((item, idx) => idx >= end && item.failed);
  if (failedIdx >= end && !extraIndices.includes(failedIdx)) {
    extraIndices.push(failedIdx);
  }
  extraIndices.sort((a, b) => a - b);
  let cursor = end;
  for (const idx of extraIndices) {
    lines.push(...renderFoldedSpan(tail.slice(cursor, idx), en));
    lines.push(renderTodoRow(tail[idx]!));
    cursor = idx + 1;
  }
  lines.push(...renderFoldedSpan(tail.slice(cursor), en));
  return lines;
}

function renderCompactTodoLines(items: readonly TodoItem[], en: boolean): string[] {
  if (items.length === 0) return [];
  if (items.length <= 3) {
    return items.map(item => renderTodoRow(item, COMPACT_TODO_TEXT_MAX_CHARS));
  }
  const keyIndices: number[] = [];
  const activeIdx = items.findIndex(item => item.status === 'in_progress');
  if (activeIdx >= 0) keyIndices.push(activeIdx);
  const failedIdx = items.findIndex(item => item.failed);
  if (failedIdx >= 0 && !keyIndices.includes(failedIdx)) keyIndices.push(failedIdx);
  if (keyIndices.length === 0) {
    const pendingIdx = items.findIndex(item => item.status !== 'completed');
    keyIndices.push(pendingIdx >= 0 ? pendingIdx : items.length - 1);
  }
  keyIndices.sort((a, b) => a - b);

  const lines: string[] = [];
  let cursor = 0;
  for (const idx of keyIndices) {
    lines.push(...renderFoldedSpan(items.slice(cursor, idx), en, { allowSingle: true, leading: cursor === 0 }));
    lines.push(renderTodoRow(items[idx]!, COMPACT_TODO_TEXT_MAX_CHARS));
    cursor = idx + 1;
  }
  lines.push(...renderFoldedSpan(items.slice(cursor), en, { allowSingle: true }));
  return lines;
}

function renderCompactChildLines(children: readonly TaskProgressChildItem[], en: boolean): string[] {
  if (children.length <= COMPACT_MAX_CHILDREN) {
    return children.map((child, idx) =>
      renderChildRow(child, idx === children.length - 1, en, COMPACT_TODO_TEXT_MAX_CHARS));
  }
  const chosen = new Set<number>();
  const addFirst = (predicate: (child: TaskProgressChildItem) => boolean) => {
    for (let i = 0; i < children.length; i++) {
      if (!chosen.has(i) && predicate(children[i]!)) {
        chosen.add(i);
        return;
      }
    }
  };
  addFirst(child => child.state === 'failed');
  // Reserve a slot for live work even when several children have failed.
  addFirst(child => !isTaskProgressChildSettled(child));
  for (let i = children.length - 1; i >= 0 && chosen.size < COMPACT_MAX_CHILDREN; i--) {
    chosen.add(i);
  }
  const shownIndices = [...chosen].sort((a, b) => a - b);
  const hiddenChildren = children.filter((_, idx) => !chosen.has(idx));
  const lines = shownIndices.map(idx =>
    renderChildRow(children[idx]!, false, en, COMPACT_TODO_TEXT_MAX_CHARS));
  const count = hiddenChildren.length;
  const unit = count === 1 ? 'subtask' : 'subtasks';
  if (hiddenChildren.some(child => child.state === 'failed')) {
    lines.push(en
      ? `<font color='grey'>└─</font> <font color='red'>✕</font> <font color='grey'>${count} more ${unit} (with failure)</font>`
      : `<font color='grey'>└─</font> <font color='red'>✕</font> <font color='grey'>另有 ${count} 个子任务（含异常）</font>`);
  } else if (hiddenChildren.every(isTaskProgressChildSettled)) {
    lines.push(en
      ? `<font color='grey'>└─ ✓ ${count} more settled ${unit}</font>`
      : `<font color='grey'>└─ ✓ 另有 ${count} 个已结束子任务</font>`);
  } else {
    lines.push(en
      ? `<font color='grey'>└─ ○ ${count} more ${unit}</font>`
      : `<font color='grey'>└─ ○ 另有 ${count} 个子任务</font>`);
  }
  return lines;
}

function childSymbol(state: TaskProgressChildItem['state']): string {
  switch (state) {
    case 'done':
      return "<font color='green'>✓</font>";
    case 'failed':
      return "<font color='red'>✕</font>";
    case 'reported':
      return "<font color='grey'>✓</font>";
    case 'waiting':
      return "<font color='orange'>●</font>";
    case 'closed':
      return "<font color='grey'>○</font>";
    case 'running':
    case 'dispatched':
    default:
      return "<font color='blue'>●</font>";
  }
}

function childStateHint(state: TaskProgressChildItem['state'], en: boolean): string | undefined {
  if (state === 'waiting') return en ? 'waiting' : '等待反馈';
  if (state === 'failed') return en ? 'failed' : '失败';
  if (state === 'reported') return en ? 'reported' : '已回报';
  if (state === 'dispatched') return en ? 'dispatched' : '已派发';
  return undefined;
}

function renderChildRow(child: TaskProgressChildItem, isLast: boolean, en: boolean, maxChars?: number): string {
  const branch = isLast ? '└─' : '├─';
  const symbol = childSymbol(child.state);
  const rawTitle = child.title.trim() || (en ? 'Subtask' : '子任务');
  const safeUrl = child.kind === 'subtopic' && child.url ? sanitizeChildLinkUrl(child.url) : undefined;
  const titlePart = safeUrl
    ? `[${escapeLinkLabel(rawTitle, maxChars)}](${safeUrl})`
    // Failed rows stay fully legible (red ✕ / 失败 hint already mark them);
    // only the successful/neutral terminal rows recede to grey.
    : isTaskProgressChildSettled(child) && child.state !== 'failed'
      ? `<font color='grey'>${escapeCardInline(rawTitle, maxChars)}</font>`
      : escapeCardInline(rawTitle, maxChars);

  const metaParts: string[] = [];
  if (child.assignee?.trim()) metaParts.push(escapeCardInline(child.assignee.trim(), maxChars));
  if (child.todos && child.todos.total > 0) metaParts.push(`${child.todos.done}/${child.todos.total}`);
  const stateHint = childStateHint(child.state, en);
  if (stateHint) metaParts.push(stateHint);

  const metaSuffix = metaParts.length > 0
    ? ` <font color='grey'>· ${metaParts.join(' · ')}</font>`
    : '';
  return `<font color='grey'>${branch}</font> ${symbol} ${titlePart}${metaSuffix}`;
}

/** 本轮已经结束时的进度状态：`label` 是停止 / 失败 / 中断等对应的文案，正常结束不带。 */
export interface TaskProgressTurnEnd { label?: string }

function summaryMeta(
  progress: SessionTaskProgressSnapshot,
  en: boolean,
  turnEnd?: TaskProgressTurnEnd,
): { tagColor: 'blue' | 'green' | 'red' | 'grey'; tagText: string; collapsedTitle: string } {
  const todos = progress.todos;
  const children = progress.children;
  const hasFailure = (todos?.items.some(i => i.failed) ?? false) || children.some(c => c.state === 'failed');
  const settled = isTaskProgressSettled(progress);

  const settledChildren = children.filter(isTaskProgressChildSettled).length;
  const childRatio = `${settledChildren}/${children.length}`;
  const reportedChildren = children.filter(c => c.state === 'reported').length;
  // The reported-subtask aggregate is shared by the ordinary summary and the
  // terminal summary: a turn-end prefix must not hide a delivered child result.
  const reportedSummary = reportedChildren > 0 && !hasFailure
    ? (() => {
        const label = reportedChildren === settledChildren
          ? (en ? 'Reported' : '已回报')
          : (en ? 'Finished' : '已结束');
        const childSummary = `${label} · ${childRatio}`;
        return todos && todos.total > 0
          ? `${en ? 'Steps' : '步骤'} ${todos.done}/${todos.total} · ${childSummary}`
          : childSummary;
      })()
    : undefined;
  // The turn is over, so unfinished steps are no longer in progress. After an ordinary
  // completion its subagents may still run: with no step left over, that label stays.
  if (turnEnd && !settled && !hasFailure && (turnEnd.label || todos?.remaining || settledChildren === children.length)) {
    const label = turnEnd.label ?? (en ? 'Turn ended' : '本轮已结束');
    const steps = todos && todos.total > 0 ? `${todos.done}/${todos.total}` : undefined;
    const ratioPart = (todos?.remaining || !children.length) && steps ? steps : childRatio;
    const tagText = reportedSummary ? `${label} · ${reportedSummary}` : `${label} · ${ratioPart}`;
    return { tagColor: 'grey', tagText,
      collapsedTitle: en ? `Task progress (${tagText})` : `任务进度（${tagText}）` };
  }
  if (reportedSummary) {
    return { tagColor: settled ? 'grey' : 'blue', tagText: reportedSummary, collapsedTitle: reportedSummary };
  }

  if (todos && todos.total > 0) {
    const ratio = `${todos.done}/${todos.total}`;
    const tagColor: 'blue' | 'green' | 'red' = hasFailure ? 'red' : settled ? 'green' : 'blue';
    const tagText = hasFailure
      ? (en ? `Attention · ${ratio}` : `存在异常 · ${ratio}`)
      : settled
        ? (en ? `Done · ${ratio}` : `已完成 · ${ratio}`)
        : (en ? `In progress · ${ratio}` : `进行中 · ${ratio}`);
    const childNote = children.length > 0
      ? (en ? ` · ${children.length} ${children.length === 1 ? 'subtask' : 'subtasks'}` : ` · ${children.length} 个子任务`)
      : '';
    const collapsedTitle = hasFailure
      ? (en ? `✕ Task progress (attention ${ratio}${childNote})` : `✕ 任务进度（存在异常 ${ratio}${childNote}）`)
      : en
        ? `✓ Task progress (done ${ratio}${childNote})`
        : `✓ 任务进度（已完成 ${ratio}${childNote}）`;
    return { tagColor, tagText, collapsedTitle };
  }

  const tagColor: 'blue' | 'green' | 'red' = hasFailure ? 'red' : settled ? 'green' : 'blue';
  const tagText = hasFailure
    ? (en ? `Subtasks · ${childRatio}` : `子任务异常 · ${childRatio}`)
    : settled
      ? (en ? `Done · ${childRatio}` : `已完成 · ${childRatio}`)
      : (en ? `Subtasks · ${childRatio}` : `子任务 · ${childRatio}`);
  const collapsedTitle = hasFailure
    ? (en ? `✕ Subtasks (attention ${childRatio})` : `✕ 任务进度（子任务异常 ${childRatio}）`)
    : en
      ? `✓ Subtasks (done ${childRatio})`
      : `✓ 任务进度（子任务已完成 ${childRatio}）`;
  return { tagColor, tagText, collapsedTitle };
}

export interface BuildTaskProgressElementsOptions {
  elementId: typeof TASK_PROGRESS_TURN_ELEMENT_ID | typeof TASK_PROGRESS_STREAM_ELEMENT_ID;
  collapsed?: boolean;
  /** Tight-budget compact fallback: keeps the active/failed step and honest folded counts in minimal bytes. */
  compact?: boolean;
  turnEnd?: TaskProgressTurnEnd;
  codexSummary?: boolean;
  includeLeadingDivider?: boolean;
  locale?: 'zh' | 'en';
  /** Card 2.0 (unified reply card) supports <text_tag> and grey-50 panel chrome;
   *  Card 1.0 (wideCard streaming card) uses v1-safe <font> and v1 collapsible_panel. */
  schemaVersion?: '1.0' | '2.0';
}

export function buildTaskProgressElements(
  progress: SessionTaskProgressSnapshot,
  opts: BuildTaskProgressElementsOptions,
): Array<Record<string, unknown>> {
  const hasTodos = !!progress.todos && progress.todos.total > 0;
  const hasChildren = progress.children.length > 0;
  if (!hasTodos && !hasChildren) return [];

  const en = opts.locale === 'en';
  const summary = opts.codexSummary && !opts.collapsed && !opts.compact && (progress.todos?.total ?? 0) > 5
    ? codexProgressSummary(progress.todos, [], en) : undefined;
  // The expanded view must still contain steps omitted by the live summary.
  const todoLines = !progress.todos ? []
    : opts.compact ? renderCompactTodoLines(progress.todos.items, en)
    : summary ? progress.todos.items.map(item => renderTodoRow(item)) : renderTodoLines(progress.todos.items, en);
  const childLines = opts.compact
    ? renderCompactChildLines(progress.children, en)
    : progress.children.map((child, idx) => renderChildRow(child, idx === progress.children.length - 1, en));
  const detailBody = [...todoLines, ...childLines].join('\n');
  const { tagColor, tagText, collapsedTitle } = summaryMeta(progress, en, opts.turnEnd);

  const isV1 = opts.schemaVersion === '1.0';
  if (opts.collapsed || summary) {
    const lead = summary ? [{ tag: 'div', element_id: opts.elementId, text: { tag: 'plain_text', content: summary } }] : [];
    const panelId = summary ? `${opts.elementId}_details` : opts.elementId;
    const panelTitle = !summary ? collapsedTitle : tagColor === 'red'
      ? (en ? '✕ A step or subtask failed' : '✕ 有步骤或子任务失败')
      : (en ? 'All steps and subtasks' : '全部步骤与子任务');
    if (isV1) {
      return [...lead, {
        tag: 'collapsible_panel',
        element_id: panelId,
        expanded: false,
        margin: '6px 0px 0px 0px',
        header: {
          title: { tag: 'plain_text', content: panelTitle },
          icon: { tag: 'standard_icon', token: 'down_outlined', color: 'grey' },
          icon_position: 'right',
          icon_expanded_angle: -180,
        },
        elements: [{ tag: 'markdown', content: detailBody }],
      }];
    }
    return [...lead, {
      tag: 'collapsible_panel',
      element_id: panelId,
      expanded: false,
      background_color: 'grey-50',
      padding: '4px 12px 10px 12px',
      margin: '4px 0px 0px 0px',
      border: { color: 'grey-50', corner_radius: '8px' },
      header: {
        title: { tag: 'plain_text', content: panelTitle },
        background_color: 'grey-50',
        padding: '8px 12px 8px 12px',
        icon: { tag: 'standard_icon', token: 'down_outlined', color: 'grey', size: '16px 16px' },
        icon_position: 'right',
        icon_expanded_angle: -180,
      },
      elements: [{ tag: 'markdown', content: detailBody }],
    }];
  }

  const titleLabel = en ? 'Task Progress' : '任务进度';
  const headerLine = isV1
    ? `**${titleLabel}** <font color='${tagColor}'>· ${tagText}</font>`
    // Tags have no 'grey': Feishu calls it 'neutral' and paints unknown names blue.
    : `**${titleLabel}** <text_tag color='${tagColor === 'grey' ? 'neutral' : tagColor}'>${tagText}</text_tag>`;
  const out: Array<Record<string, unknown>> = [];
  if (opts.includeLeadingDivider) {
    out.push({ tag: 'hr', element_id: `${opts.elementId}_hr` });
  }
  out.push({
    tag: 'markdown',
    element_id: opts.elementId,
    content: `${headerLine}\n${detailBody}`,
  });
  return out;
}
