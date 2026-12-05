import { createHash } from 'node:crypto';
import { dispatchArgTakesValue, parseDispatchArgs } from '../cli/dispatch-args.js';

export interface DispatchHandoffOrigin {
  sessionId: string;
  larkAppId: string;
  turnId: string;
  dispatchAttempt?: number;
}

export type DispatchHandoffRequestError =
  | 'invalid_root'
  | 'invalid_origin'
  | 'invalid_argv'
  | 'brief_snapshot_required'
  | 'handoff_command_too_long';

export type DispatchHandoffRequestResult =
  | { ok: true; value: { argv: string[]; command: string; prompt: string; turnId: string } }
  | { ok: false; error: DispatchHandoffRequestError };

function quoteArg(value: string): string {
  return /^[A-Za-z0-9_./~:=@%+-]+$/.test(value) ? value : `'${value.replace(/'/g, `'\\''`)}'`;
}

function withoutOption(argv: readonly string[], option: string): string[] {
  const result = [argv[0]!];
  for (let index = 1; index < argv.length; index += 1) {
    const token = argv[index]!;
    const equals = token.indexOf('=');
    const flag = equals >= 0 ? token.slice(0, equals) : token;
    const takesValue = dispatchArgTakesValue(flag);
    if (flag === option) {
      if (takesValue && equals < 0) index += 1;
      continue;
    }
    result.push(token);
    // Copy an option and its value as one unit. A brief/bot/session value that
    // itself looks like --session-id or --brief-file must never be rewritten.
    if (takesValue && equals < 0 && index + 1 < argv.length) {
      index += 1;
      result.push(argv[index]!);
    }
  }
  return result;
}

/**
 * Canonical replay shared by the CLI producer and daemon consumer. The caller
 * has already read any brief file (including stdin); only those immutable bytes
 * cross the asynchronous handoff boundary, never a path in another session.
 *
 * The turn id identifies a logical request: caller session/app, authoritative
 * origin turn/attempt and the full canonical argv. A transport retry therefore
 * keeps one id, while another origin or changed brief is independent work.
 */
export function buildDispatchHandoffRequest(input: {
  dispatchRoot: string;
  argv: readonly string[];
  briefSnapshot?: string;
  origin: DispatchHandoffOrigin;
}): DispatchHandoffRequestResult {
  const dispatchRoot = input.dispatchRoot.trim();
  if (!/^om_[A-Za-z0-9_-]{1,128}$/.test(dispatchRoot)) return { ok: false, error: 'invalid_root' };
  const sessionId = input.origin.sessionId.trim();
  const larkAppId = input.origin.larkAppId.trim();
  const originTurnId = input.origin.turnId.trim();
  if (!sessionId || !larkAppId || !originTurnId || originTurnId.length > 256
    || (input.origin.dispatchAttempt !== undefined
      && (!Number.isSafeInteger(input.origin.dispatchAttempt) || input.origin.dispatchAttempt <= 0))) {
    return { ok: false, error: 'invalid_origin' };
  }
  if (input.argv.length < 2 || input.argv.length > 128
    || input.argv.some(arg => typeof arg !== 'string') || input.argv[0] !== 'dispatch') {
    return { ok: false, error: 'invalid_argv' };
  }
  const parsed = parseDispatchArgs(input.argv.slice(1));
  if (!parsed.ok) return { ok: false, error: 'invalid_argv' };
  if (parsed.value.briefFile !== undefined && input.briefSnapshot === undefined) {
    return { ok: false, error: 'brief_snapshot_required' };
  }
  if (parsed.value.help || parsed.value.continueBinding !== undefined
    || parsed.value.into !== dispatchRoot || parsed.value.standby
    || !['publish', 'publish-and-relay', 'reply'].includes(parsed.value.resultDelivery ?? '')) {
    return { ok: false, error: 'invalid_argv' };
  }

  let argv = withoutOption(input.argv, '--session-id');
  if (parsed.value.briefFile !== undefined) {
    // The file wins over --brief in cmdDispatch. Remove every spelling of both
    // before appending its frozen bytes, so replay cannot re-read or double-apply
    // an earlier inline brief. --steer/session-mode still apply once on replay.
    argv = withoutOption(withoutOption(argv, '--brief'), '--brief-file');
    argv.push('--brief', input.briefSnapshot!);
  }
  const canonical = parseDispatchArgs(argv.slice(1));
  if (!canonical.ok || canonical.value.sessionId !== undefined || canonical.value.briefFile !== undefined
    || canonical.value.into !== dispatchRoot || !(canonical.value.brief ?? '').trim()) {
    return { ok: false, error: 'invalid_argv' };
  }

  const command = ['botmux', ...argv].map(quoteArg).join(' ');
  const prompt = [
    '【派发交回】本话题的派单回报绑定属于你所在会话；调用方不能代派，已将本次派发交回。',
    '请在原绑定内执行下面这条命令，并按其 --result-delivery 约定回报；不要改投管家会话，不要重发历史报告。',
    command,
  ].join('\n');
  // Keep the historical command ceiling, and always leave headroom below the
  // daemon's 20,000-code-unit prompt boundary. Never truncate a brief to fit.
  if (command.length > 18_000 || prompt.length > 20_000) return { ok: false, error: 'handoff_command_too_long' };
  const identity = JSON.stringify({
    version: 1,
    dispatchRoot,
    callerSessionId: sessionId,
    callerLarkAppId: larkAppId,
    originTurnId,
    originDispatchAttempt: input.origin.dispatchAttempt ?? null,
    argv,
  });
  const turnId = `handoff:${createHash('sha256').update(identity).digest('hex').slice(0, 16)}`;
  return { ok: true, value: { argv, command, prompt, turnId } };
}

/** Resolve the delivery anchor from the signed scope, falling back to the live
 * owner's scope for legacy bindings. Legacy sessions default to thread just as
 * report continuation does. The real owner root must still match the signed
 * dispatch root, otherwise exact-session delivery would cross a topic boundary. */
export function resolveDispatchHandoffThreadRoot(input: {
  dispatchRoot: string;
  bindingScope?: 'thread' | 'chat';
  targetScope?: 'thread' | 'chat';
  targetRootMessageId?: string | null;
}): { ok: true; threadRootId?: string }
  | { ok: false; error: 'binding_scope_unsupported' | 'binding_thread_root_missing' | 'binding_thread_root_mismatch' } {
  const scope = input.bindingScope ?? input.targetScope ?? 'thread';
  if (scope === 'chat') return { ok: true };
  if (scope !== 'thread') return { ok: false, error: 'binding_scope_unsupported' };
  const threadRootId = input.targetRootMessageId?.trim() ?? '';
  if (!/^om_[A-Za-z0-9_-]{1,128}$/.test(threadRootId)) return { ok: false, error: 'binding_thread_root_missing' };
  if (threadRootId !== input.dispatchRoot) return { ok: false, error: 'binding_thread_root_mismatch' };
  return { ok: true, threadRootId };
}
