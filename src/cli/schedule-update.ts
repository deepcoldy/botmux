import { readFileSync } from 'node:fs';
import { normalizeScheduleResultDelivery, type ScheduleResultDelivery } from '../core/schedule-result-targets.js';
import { normalizeCalendarBinding, normalizeCalendarDayType } from '../services/work-calendar.js';
import {
  DEFAULT_MESSAGE_TRIGGER_MAX_PER_HOUR,
  MAX_MESSAGE_TRIGGER_MAX_PER_DAY,
  MAX_MESSAGE_TRIGGER_MAX_PER_HOUR,
  parseMessageTriggerKeywords,
  parseMessageTriggerSenders,
  readMessageTriggerInput,
  type MessageTriggerInput,
} from '../core/schedule-message-trigger-shape.js';
import type { ScheduleMessageTrigger } from '../types.js';

export const SCHEDULE_UPDATE_USAGE = [
  'botmux schedule update <id> [--schedule 频率] [--prompt TEXT | --prompt-file FILE] [--calendar NAME | --calendar none] [--calendar-day-type workday|restday] [--silent | --no-silent] [--on-message-from ID,... [--trigger-chat-id CHAT] [--trigger-include KW,...] [--trigger-exclude KW,...] [--max-per-hour N] [--max-per-day N] | --no-message-trigger] [--lark-app-id APP]',
  '',
  '原地修改定时任务：任务 ID、执行位置、前置条件、日历规则、创建人身份和执行记录都保留；不补跑，也不立即触发。',
  '可改的字段（至少一项，可组合）:',
  '  --schedule <频率>           执行频率，写法同 schedule add："每日17:50" / "every 4h" / "0 */4 * * *" / "30m"',
  '                              改后按新频率从现在起重新计算下次执行时间',
  '  --prompt <文本>             新的完整提示词',
  '  --prompt-file <文件>        从 UTF-8 文件读取新的完整提示词（与 --prompt 二选一）',
  '  --calendar <名称|none>      改绑工作日历；none 解绑',
  '  --calendar-day-type <类型>  workday 仅工作日 / restday 仅休息日',
  '  --silent / --no-silent      开启/关闭静默执行：不发「执行中」提示，模型判断是否 botmux send 报警',
  '  --result-users ID,EMAIL,... / --result-chats CHAT,...  替换全部结果接收目标，用户与群聊二选一，各自可多选',
  '  --result-position direct|new-topic|task  私聊直接发送、每次新话题或本任务专属话题（与 --result-users 一起使用）',
  '  --result-topic-title TITLE  私聊话题标题（与 --result-users 一起使用）',
  '  --no-result-delivery        清除显式投递；个人任务切回群聊时请在 Dashboard 选择群聊',
  '消息触发（指定机器人在群里 @ 本 Bot 时立即执行一次，按任务创建人的身份运行）:',
  '  --on-message-from <ID,...>  允许触发的机器人：open_id(ou_)、union_id(on_) 或 app_id(cli_)，逗号分隔；重复设置即整体替换',
  '  --trigger-chat-id <CHAT>    监听的群，默认任务所在群（必须是任务自己的群）',
  '  --trigger-include <KW,...>  只有正文包含其中任一关键词才触发（不区分大小写，逗号分隔）',
  '  --trigger-exclude <KW,...>  正文包含其中任一关键词就不触发；不触发的消息按普通消息处理',
  `  --max-per-hour <N>          每小时最多触发次数（默认 ${DEFAULT_MESSAGE_TRIGGER_MAX_PER_HOUR}，上限 ${MAX_MESSAGE_TRIGGER_MAX_PER_HOUR}）`,
  `  --max-per-day <N>           24 小时内最多触发次数（默认不另设，上限 ${MAX_MESSAGE_TRIGGER_MAX_PER_DAY}）`,
  '                              触发消息的正文、附件清单和消息 id 会作为「不可信数据」交给本次执行',
  '  --no-message-trigger        关闭消息触发（暂停任务只停定时执行，不停消息触发）',
  '                              只有任务创建人或 Bot 管理员能设置；任务必须带创建人身份（真人建的任务）',
  '                              只支持长期重复执行的任务（一次性、限定次数、--until-done 任务不能设置）',
  '其他:',
  '  --lark-app-id <APP>         指定任务所属的 Bot（默认取当前会话的 Bot）',
  '示例:',
  '  botmux schedule update a1b2c3d4 --schedule "every 4h"',
  '  botmux schedule update a1b2c3d4 --schedule "0 9 * * 1-5" --prompt-file prompt.md',
  '  botmux schedule update a1b2c3d4 --silent',
  '  botmux schedule update a1b2c3d4 --no-silent',
  '  botmux schedule update a1b2c3d4 --on-message-from ou_xxx --max-per-hour 10',
  '  botmux schedule update a1b2c3d4 --on-message-from cli_xxx --trigger-include 取数 --trigger-exclude 测试 --max-per-day 30',
  '  botmux schedule update a1b2c3d4 --no-message-trigger',
].join('\n');

export const SCHEDULE_EXPRESSION_EXAMPLES = '"每日17:50" / "每周一10:00" / "every 2h" / "30m" / "0 */4 * * *"';

/** `--help` / `-h` in flag position: the caller prints the usage and exits 0. */
export class ScheduleUpdateHelpRequested extends Error {
  constructor() { super(SCHEDULE_UPDATE_USAGE); }
}

/** Bad arguments: the caller prints the message plus the usage, never a stack. */
export class ScheduleUpdateUsageError extends Error {}

export interface ScheduleUpdateInput {
  prompt?: string;
  schedule?: string;
  calendar?: string | null;
  calendarDayType?: 'workday' | 'restday';
  silent?: boolean;
  resultDelivery?: ScheduleResultDelivery | null;
  /** Set (object) or clear (null) the message trigger. */
  messageTrigger?: MessageTriggerInput | null;
}

const UPDATE_FLAGS = ['--schedule', '--prompt', '--prompt-file', '--lark-app-id', '--calendar', '--calendar-day-type',
  '--on-message-from', '--trigger-chat-id', '--max-per-hour', '--max-per-day', '--trigger-include', '--trigger-exclude', '--result-users', '--result-chats', '--result-position', '--result-topic-title'];
/** Boolean switches: no value, at most one of each, and never both at once. */
const UPDATE_SWITCHES = ['--silent', '--no-silent', '--no-message-trigger', '--no-result-delivery'] as const;

export interface MessageTriggerFlagValues {
  onMessageFrom?: string;
  triggerChatId?: string;
  maxPerHour?: string;
  maxPerDay?: string;
  triggerInclude?: string;
  triggerExclude?: string;
}

/** Read the trigger flags out of a raw argv (`--flag value` or `--flag=value`). */
export function messageTriggerFlagValues(get: (flag: string) => string | undefined): MessageTriggerFlagValues {
  return {
    onMessageFrom: get('--on-message-from'),
    triggerChatId: get('--trigger-chat-id'),
    maxPerHour: get('--max-per-hour'),
    maxPerDay: get('--max-per-day'),
    triggerInclude: get('--trigger-include'),
    triggerExclude: get('--trigger-exclude'),
  };
}

const MESSAGE_TRIGGER_DETAIL_FLAGS = '--trigger-chat-id / --trigger-include / --trigger-exclude / --max-per-hour / --max-per-day';

/**
 * `--on-message-from` and its detail flags / `--no-message-trigger` → the wire
 * value (object = set, null = clear, undefined = untouched). Shared by
 * `update` and `add`.
 */
export function readMessageTriggerFlags(
  values: MessageTriggerFlagValues,
  clear: boolean,
): MessageTriggerInput | null | undefined {
  const { onMessageFrom, triggerChatId, maxPerHour, maxPerDay, triggerInclude, triggerExclude } = values;
  const hasDetail = [triggerChatId, maxPerHour, maxPerDay, triggerInclude, triggerExclude].some(v => v !== undefined);
  if (clear) {
    if (onMessageFrom !== undefined || hasDetail) {
      throw new ScheduleUpdateUsageError(`--no-message-trigger 不能与 --on-message-from / ${MESSAGE_TRIGGER_DETAIL_FLAGS} 同时使用`);
    }
    return null;
  }
  if (onMessageFrom === undefined) {
    if (hasDetail) {
      throw new ScheduleUpdateUsageError(`${MESSAGE_TRIGGER_DETAIL_FLAGS} 需要和 --on-message-from 一起使用`);
    }
    return undefined;
  }
  const readCount = (raw: string | undefined, flag: string, upper: number): number | undefined => {
    if (raw === undefined) return undefined;
    if (!/^\d+$/.test(raw)) throw new ScheduleUpdateUsageError(`${flag} 需要 1–${upper} 的整数`);
    return Number(raw);
  };
  const max = readCount(maxPerHour, '--max-per-hour', MAX_MESSAGE_TRIGGER_MAX_PER_HOUR);
  const maxDay = readCount(maxPerDay, '--max-per-day', MAX_MESSAGE_TRIGGER_MAX_PER_DAY);
  const parsed = readMessageTriggerInput({
    senderIds: parseMessageTriggerSenders(onMessageFrom),
    ...(triggerChatId !== undefined ? { chatId: triggerChatId } : {}),
    ...(max !== undefined ? { maxPerHour: max } : {}),
    ...(maxDay !== undefined ? { maxPerDay: maxDay } : {}),
    ...(triggerInclude !== undefined ? { includeKeywords: parseMessageTriggerKeywords(triggerInclude) } : {}),
    ...(triggerExclude !== undefined ? { excludeKeywords: parseMessageTriggerKeywords(triggerExclude) } : {}),
  });
  if (!parsed.ok) {
    throw new ScheduleUpdateUsageError(parsed.error === 'invalid_message_trigger_chat'
      ? '--trigger-chat-id 需要一个群 id（oc_ 开头）'
      : parsed.error === 'invalid_message_trigger_max_per_hour'
        ? `--max-per-hour 需要 1–${MAX_MESSAGE_TRIGGER_MAX_PER_HOUR} 的整数`
        : parsed.error === 'invalid_message_trigger_max_per_day'
          ? `--max-per-day 需要 1–${MAX_MESSAGE_TRIGGER_MAX_PER_DAY} 的整数`
          : parsed.error === 'invalid_message_trigger_keywords'
            ? '--trigger-include / --trigger-exclude 需要 1–20 个非空关键词（每个最多 100 字），逗号分隔'
            : '--on-message-from 需要 1–20 个机器人 id（ou_ / on_ / cli_ 开头），逗号分隔');
  }
  return parsed.input;
}

/**
 * Parse before any mutation; preserve prompt bytes, including trailing newlines.
 * `validateSchedule` is the same parser `schedule add` uses; it throws on an
 * expression it cannot read, and that is reported here, before contacting the
 * daemon (which parses it again when it commits).
 */
export function readScheduleUpdate(
  args: readonly string[],
  options: { validateSchedule?: (raw: string) => unknown } = {},
): ScheduleUpdateInput {
  let id: string | undefined;
  const values = new Map<string, string>();
  const switches = new Set<string>();
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (arg === '--help' || arg === '-h') throw new ScheduleUpdateHelpRequested();
    if (!arg.startsWith('--')) {
      if (id !== undefined) throw new ScheduleUpdateUsageError(`多余的参数: ${arg}`);
      id = arg;
      continue;
    }
    const equals = arg.indexOf('=');
    const flag = equals < 0 ? arg : arg.slice(0, equals);
    if ((UPDATE_SWITCHES as readonly string[]).includes(flag)) {
      // `--silent=true` would silently mean nothing here; refuse rather than guess.
      if (equals >= 0) throw new ScheduleUpdateUsageError(`${flag} 不接受取值`);
      if (switches.has(flag)) throw new ScheduleUpdateUsageError(`参数重复（duplicate）: ${flag}`);
      switches.add(flag);
      continue;
    }
    if (!UPDATE_FLAGS.includes(flag)) throw new ScheduleUpdateUsageError(`不认识的参数: ${flag}`);
    if (values.has(flag)) throw new ScheduleUpdateUsageError(`参数重复（duplicate）: ${flag}`);
    const value = equals < 0 ? args[++i] : arg.slice(equals + 1);
    if (value === undefined || value.length === 0) throw new ScheduleUpdateUsageError(`${flag} 需要一个值`);
    values.set(flag, value);
  }
  if (!id) throw new ScheduleUpdateUsageError('缺少任务 id');
  if (values.has('--prompt') && values.has('--prompt-file')) {
    throw new ScheduleUpdateUsageError('--prompt 和 --prompt-file 只能二选一');
  }
  if (switches.has('--silent') && switches.has('--no-silent')) {
    throw new ScheduleUpdateUsageError('--silent 和 --no-silent 只能二选一');
  }
  const messageTrigger = readMessageTriggerFlags(
    messageTriggerFlagValues(flag => values.get(flag)),
    switches.has('--no-message-trigger'),
  );
  const hasResultDelivery = values.has('--result-users') || values.has('--result-chats');
  if (hasResultDelivery && switches.has('--no-result-delivery')) throw new ScheduleUpdateUsageError('结果收件人与 --no-result-delivery 不能同时使用');
  const resultPosition = values.get('--result-position');
  if ((resultPosition !== undefined || values.has('--result-topic-title')) && !values.has('--result-users')) {
    throw new ScheduleUpdateUsageError('--result-position / --result-topic-title 需要 --result-users');
  }
  if (resultPosition !== undefined && !['direct', 'new-topic', 'task'].includes(resultPosition)) {
    throw new ScheduleUpdateUsageError('--result-position 只接受 direct、new-topic、task');
  }
  let resultDelivery: ScheduleResultDelivery | null | undefined;
  try {
    if (hasResultDelivery) resultDelivery = normalizeScheduleResultDelivery({
      users: values.get('--result-users')?.split(',') ?? [], chats: values.get('--result-chats')?.split(',') ?? [],
      ...(resultPosition !== undefined ? { position: resultPosition === 'direct' ? 'top-level' : resultPosition } : {}),
      ...(values.has('--result-topic-title') ? { topicTitle: values.get('--result-topic-title') } : {}),
    });
    else if (switches.has('--no-result-delivery')) resultDelivery = null;
  } catch { throw new ScheduleUpdateUsageError('结果收件人需为飞书邮箱、ou_/on_ 用户 ID 或 oc_ 群 ID'); }
  if (!['--schedule', '--prompt', '--prompt-file', '--calendar', '--calendar-day-type'].some(flag => values.has(flag))
    && !switches.has('--silent') && !switches.has('--no-silent') && messageTrigger === undefined && resultDelivery === undefined) {
    throw new ScheduleUpdateUsageError('没有要修改的字段');
  }
  const schedule = values.get('--schedule')?.trim();
  if (values.has('--schedule')) {
    if (!schedule) throw new ScheduleUpdateUsageError('--schedule 需要一个值');
    try { options.validateSchedule?.(schedule); }
    catch (error) {
      const reason = error instanceof Error ? error.message : String(error);
      throw new ScheduleUpdateUsageError(`无法解析频率 "${schedule}": ${reason}\n可用写法与 schedule add 相同，例如 ${SCHEDULE_EXPRESSION_EXAMPLES}`);
    }
  }
  const prompt = values.has('--prompt-file')
    ? readPromptFile(values.get('--prompt-file')!)
    : values.get('--prompt');
  if (prompt !== undefined && !prompt.trim()) throw new ScheduleUpdateUsageError('提示词不能为空（prompt must not be empty）');
  const calendar = values.get('--calendar');
  let calendarDayType: 'workday' | 'restday' | undefined;
  let calendarBinding: string | null | undefined;
  try {
    if (values.has('--calendar-day-type')) calendarDayType = normalizeCalendarDayType(values.get('--calendar-day-type'));
    if (calendar !== undefined) calendarBinding = calendar === 'none' ? null : normalizeCalendarBinding(calendar);
  } catch (error) {
    throw new ScheduleUpdateUsageError(error instanceof Error ? error.message : String(error));
  }
  return {
    ...(schedule ? { schedule } : {}),
    ...(prompt !== undefined ? { prompt } : {}),
    ...(calendarBinding !== undefined ? { calendar: calendarBinding } : {}),
    ...(calendarDayType ? { calendarDayType } : {}),
    ...(switches.has('--silent') || switches.has('--no-silent') ? { silent: switches.has('--silent') } : {}),
    ...(messageTrigger !== undefined ? { messageTrigger } : {}),
    ...(resultDelivery !== undefined ? { resultDelivery } : {}),
  };
}

function readPromptFile(path: string): string {
  try { return readFileSync(path, 'utf8'); }
  catch (error) {
    throw new ScheduleUpdateUsageError(`无法读取 --prompt-file ${path}: ${(error as NodeJS.ErrnoException).code ?? String(error)}`);
  }
}

/** What `schedule add|update` prints about the message trigger it just set. */
export function messageTriggerReceiptLines(trigger: ScheduleMessageTrigger | null, enabled: boolean): string[] {
  if (!trigger) return ['消息触发: 已关闭'];
  return [
    `消息触发: ${trigger.senderIds.join(', ')} 在群 ${trigger.chatId} @ 本 Bot 时立即执行一次，按任务创建人身份运行`,
    ...messageTriggerFilterLines(trigger).map(line => `   ${line}`),
    `   ${messageTriggerLimitText(trigger)}；执行中再来的消息排队补跑一次`,
    enabled
      ? '   ⓘ 定时执行仍按频率进行；只想靠消息触发，可 botmux schedule pause 暂停定时（消息触发不受暂停影响）'
      : '   ⓘ 任务已暂停：不会按时间执行，只由消息触发；关闭消息触发用 --no-message-trigger',
  ];
}

/** Content-filter summary lines (empty when no filter is set). */
export function messageTriggerFilterLines(trigger: ScheduleMessageTrigger): string[] {
  return [
    ...(trigger.includeKeywords?.length ? [`正文需包含任一: ${trigger.includeKeywords.join(', ')}`] : []),
    ...(trigger.excludeKeywords?.length ? [`正文包含即不触发: ${trigger.excludeKeywords.join(', ')}`] : []),
  ];
}

export function messageTriggerLimitText(trigger: ScheduleMessageTrigger): string {
  return `每小时最多 ${trigger.maxPerHour ?? DEFAULT_MESSAGE_TRIGGER_MAX_PER_HOUR} 次`
    + (trigger.maxPerDay !== undefined ? `、24 小时内最多 ${trigger.maxPerDay} 次` : '');
}
