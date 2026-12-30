import { isAbsolute } from 'node:path';

/** Strict, side-effect-free argv parsing for `botmux dispatch`. */

export interface DispatchArgs {
  help: boolean;
  sessionId?: string;
  title?: string;
  sharedThread?: string;
  brief?: string;
  briefFile?: string;
  /** Internal replay form: UTF-8 brief bytes encoded as strict base64. */
  briefBase64?: string;
  chatId?: string;
  repo?: string;
  startIn?: string;
  model?: string;
  reasoningEffort?: string;
  into?: string;
  /** `--into` only: continue the topic's (possibly closed) session or start fresh. */
  sessionMode?: string;
  resultDelivery?: string;
  /** Standalone: ask the host to move a thread-scoped report binding to this live session. */
  continueBinding?: string;
  /** With --continue-binding: perform the transfer instead of only prechecking it. */
  apply?: boolean;
  /** Requirement shown in the task-tree card header. */
  taskId?: string;
  taskUrl?: string;
  /** `review` marks the child topic as a review node in the task tree. */
  kind?: string;
  standby: boolean;
  steer: boolean;
  delegates?: string[];
  noDelegates?: string[];
  bots: string[];
  botApps: string[];
}

/** A stable app target and existing root distinguish an atomic repo launch
 * from the legacy --bot text command and the standby/new-topic paths. */
export function topicDispatchDirectory(args: DispatchArgs): string | undefined {
  return args.startIn ?? (args.into && args.botApps.length > 0 && !args.standby ? args.repo : undefined);
}

/** Whether a dispatch targets a new topic with `--repo` via authenticated IPC
 *  for a single local `--bot-app` (with or without `--model`/`--reasoning-effort`). */
export function isNewTopicRepoDispatch(args: DispatchArgs): boolean {
  return Boolean(
    args.repo !== undefined
    && !args.into
    && topicDispatchDirectory(args) === undefined
    && !args.standby
    && !args.sharedThread
    && args.botApps.length === 1
    && args.bots.length === 0,
  );
}

/** Fail-closed flag compatibility check for new-topic `--repo` IPC launches,
 *  mirroring `topicStart` so options not carried by the launch request are
 *  rejected before any side effects. Returns `null` when valid. */
export function validateNewTopicRepoDispatchArgs(args: DispatchArgs): string | null {
  if (!isNewTopicRepoDispatch(args)) return null;
  if (!isAbsolute(args.repo!)) {
    return '--repo 覆盖目标 Bot 工作目录时需要绝对路径。';
  }
  if (args.steer
      || args.sessionMode !== undefined
      || args.resultDelivery !== undefined
      || (args.delegates?.length ?? 0) > 0
      || (args.noDelegates?.length ?? 0) > 0
      || args.taskId !== undefined
      || args.taskUrl !== undefined
      || args.kind !== undefined) {
    return '新建话题 --repo 覆盖工作目录暂不支持与 --steer、--session-mode、--result-delivery、--delegate/--no-delegate、--task-id/--task-url/--kind 混用。';
  }
  return null;
}

/** Options that the direct new-topic launch cannot deliver. Check before any grant or provider write. */
export function unsupportedDirectLaunchOption(args: DispatchArgs): string | undefined {
  if (args.into || args.sharedThread || args.startIn || (args.model === undefined && args.reasoningEffort === undefined)) return;
  if (args.repo !== undefined) {
    if (args.botApps.length && args.bots.length) return '--bot';
    if (args.standby) return '--standby';
    return;
  }
  if (args.resultDelivery && args.resultDelivery !== 'relay') return '--result-delivery';
  if (args.delegates?.length) return '--delegate';
  if (args.noDelegates?.length) return '--no-delegate';
  if (args.steer) return '--steer';
}

export function dispatchRelayTimeoutMs(args: DispatchArgs): number {
  const targets = new Set(args.botApps.map(spec => spec.split(':', 1)[0]?.trim()));
  const count = topicDispatchDirectory(args) === undefined && !args.sharedThread ? 1 : Math.max(1, targets.size);
  return count * 120_000;
}

/**
 * The only new-topic shape that can keep working with multi-topic orchestration
 * off. Every richer option still hits the feature gate rather than being
 * silently discarded by the legacy two-message publish flow.
 */
export function shouldUseLegacyPublishFallback(args: DispatchArgs, multiTopicEnabled: boolean): boolean {
  const hasBriefFile = args.briefFile !== undefined;
  const hasBriefBase64 = args.briefBase64 !== undefined;
  return !multiTopicEnabled
    && args.into === undefined
    && args.botApps.length === 1
    && args.bots.length === 0
    && !!args.title?.trim()
    && hasBriefFile !== hasBriefBase64
    && (args.briefFile === undefined || !!args.briefFile.trim())
    && (args.briefBase64 === undefined || !!args.briefBase64)
    && args.brief === undefined
    && args.resultDelivery === 'publish'
    && args.sharedThread === undefined
    && args.repo === undefined
    && args.startIn === undefined
    && args.model === undefined
    && args.reasoningEffort === undefined
    && args.sessionMode === undefined
    && !args.standby
    && !args.steer
    && !args.apply
    && args.continueBinding === undefined
    && args.taskId === undefined
    && args.taskUrl === undefined
    && args.kind === undefined
    && args.delegates === undefined
    && args.noDelegates === undefined;
}

export type DispatchArgsErrorCode =
  | 'UNKNOWN_OPTION'
  | 'UNEXPECTED_ARGUMENT'
  | 'OPTION_VALUE_REQUIRED'
  | 'DUPLICATE_OPTION'
  | 'CONFLICTING_OPTIONS';

export type DispatchArgsResult =
  | { ok: true; value: DispatchArgs }
  | { ok: false; errorCode: DispatchArgsErrorCode; error: string; option?: string };

const VALUE_FLAGS = new Map<string, keyof Pick<DispatchArgs,
  'sessionId' | 'title' | 'brief' | 'briefFile' | 'briefBase64' | 'chatId' | 'repo' | 'startIn' | 'into' | 'sessionMode' | 'resultDelivery' | 'model' | 'reasoningEffort'
  | 'sharedThread' | 'taskId' | 'taskUrl' | 'kind' | 'continueBinding'
>>([
  ['--session-id', 'sessionId'],
  ['--title', 'title'],
  ['--shared-thread', 'sharedThread'],
  ['--brief', 'brief'],
  ['--brief-file', 'briefFile'],
  ['--brief-base64', 'briefBase64'],
  ['--chat-id', 'chatId'],
  ['--repo', 'repo'],
  ['--start-in', 'startIn'],
  ['--into', 'into'],
  ['--session-mode', 'sessionMode'],
  ['--result-delivery', 'resultDelivery'],
  ['--continue-binding', 'continueBinding'],
  ['--model', 'model'],
  ['--reasoning-effort', 'reasoningEffort'],
  ['--task-id', 'taskId'],
  ['--task-url', 'taskUrl'],
  ['--kind', 'kind'],
]);

const REPEATABLE_VALUE_FLAGS = new Map<string, 'bots' | 'botApps'>([
  ['--bot', 'bots'],
  ['--bot-app', 'botApps'],
]);

const DELEGATE_FLAG = '--delegate';
const NO_DELEGATE_FLAG = '--no-delegate';

const BOOLEAN_FLAGS = new Map<string, 'standby' | 'steer' | 'help' | 'apply'>([
  ['--standby', 'standby'],
  ['--steer', 'steer'],
  ['--help', 'help'],
  ['-h', 'help'],
  ['--apply', 'apply'],
]);

/** Whether a flag consumes a following token when it has no `=value` suffix.
 * Shared with canonical argv rewriters so flag-shaped option values stay data. */
export function dispatchArgTakesValue(flag: string): boolean {
  return VALUE_FLAGS.has(flag) || REPEATABLE_VALUE_FLAGS.has(flag) || flag === DELEGATE_FLAG || flag === NO_DELEGATE_FLAG;
}

export function encodeDispatchBriefBase64(text: string): string {
  return Buffer.from(text, 'utf8').toString('base64');
}

/** Strictly decode the internal replay representation. Buffer.from alone is
 * deliberately permissive about malformed base64, so round-trip the input too. */
export function decodeDispatchBriefBase64(value: string): string | undefined {
  if (value.length % 4 !== 0 || !/^[A-Za-z0-9+/]*={0,2}$/.test(value)) return undefined;
  const decoded = Buffer.from(value, 'base64');
  if (decoded.toString('base64') !== value) return undefined;
  return decoded.toString('utf8');
}

function fail(
  errorCode: DispatchArgsErrorCode,
  error: string,
  option?: string,
): DispatchArgsResult {
  return { ok: false, errorCode, error, ...(option ? { option } : {}) };
}

/**
 * Outside the legacy help short-circuit, parse every token exactly once.
 * Historically cmdDispatch pulled out known options and silently ignored the
 * rest. That is unsafe for launch controls: an older binary could ignore a
 * model flag and dispatch with its default.
 */
export function parseDispatchArgs(args: readonly string[]): DispatchArgsResult {
  const value: DispatchArgs = {
    help: false,
    standby: false,
    steer: false,
    bots: [],
    botApps: [],
  };

  // Preserve the historical help short-circuit exactly: help has always been
  // safe to invoke alongside incomplete or future arguments because cmdDispatch
  // returned before inspecting anything else.
  if (args.includes('--help') || args.includes('-h')) {
    value.help = true;
    return { ok: true, value };
  }

  for (let index = 0; index < args.length; index += 1) {
    const token = args[index]!;
    const equals = token.indexOf('=');
    const flag = equals >= 0 ? token.slice(0, equals) : token;

    const singletonKey = VALUE_FLAGS.get(flag);
    const repeatableKey = REPEATABLE_VALUE_FLAGS.get(flag);
    if (flag === DELEGATE_FLAG || flag === NO_DELEGATE_FLAG) {
      const optionValue = equals >= 0 ? token.slice(equals + 1) : args[index + 1];
      if (optionValue === undefined || optionValue === '') {
        return fail('OPTION_VALUE_REQUIRED', `${flag} requires a value`, flag);
      }
      if (equals < 0) index += 1;
      if (flag === DELEGATE_FLAG) (value.delegates ??= []).push(optionValue);
      else (value.noDelegates ??= []).push(optionValue);
      continue;
    }
    if (singletonKey || repeatableKey) {
      const optionValue = equals >= 0 ? token.slice(equals + 1) : args[index + 1];
      // Preserve argValue's historical treatment of dash-prefixed values. A
      // quoted Markdown list (`--brief '- item'`) and values such as `-x` are
      // data, not proof that this option was omitted.
      if (optionValue === undefined) {
        return fail('OPTION_VALUE_REQUIRED', `${flag} requires a value`, flag);
      }
      if (equals < 0) index += 1;
      if (singletonKey) {
        if ((singletonKey === 'sharedThread' || singletonKey === 'repo' || singletonKey === 'startIn' || singletonKey === 'model' || singletonKey === 'reasoningEffort')
            && value[singletonKey] !== undefined) {
          return fail('DUPLICATE_OPTION', `${flag} may only be specified once`, flag);
        }
        // argValue historically returned the first occurrence. Keep that
        // precedence while still consuming and validating every token.
        if (value[singletonKey] === undefined) value[singletonKey] = optionValue;
      } else {
        value[repeatableKey!].push(optionValue);
      }
      continue;
    }

    const booleanKey = BOOLEAN_FLAGS.get(flag);
    if (booleanKey && equals < 0) {
      value[booleanKey] = true;
      continue;
    }

    if (token.startsWith('-')) {
      return fail('UNKNOWN_OPTION', `unknown option: ${flag}`, flag);
    }
    return fail('UNEXPECTED_ARGUMENT', `unexpected positional argument: ${token}`);
  }

  if (value.repo !== undefined && value.startIn !== undefined) {
    return fail('CONFLICTING_OPTIONS', '--repo 和 --start-in 只能指定一个目录。');
  }
  return { ok: true, value };
}
