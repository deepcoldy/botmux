/**
 * `botmux send` in a native gateway (WeCom) session: hand one plain-text
 * message of the live turn to the session's dedicated core, which its gateway
 * delivers — into the turn's stream card when there is one, as a message of its
 * own otherwise — and report how it was settled.
 *
 * The Feishu send path is not available here (the session has no Lark
 * transport); this is the whole command in such a session. The `--response-kind`
 * rules are Feishu's. Only plain text: attachments, cards, @mentions and other
 * Feishu targets are refused with the reason; the flags that only say "do not"
 * (`--no-mention`, `--no-quote`, `--no-auto-mention`) mean nothing more here and
 * are accepted.
 *
 * Exit codes: 0 sent, 1 not sent or not confirmed (the model should look before
 * sending again), 2 a usage or authority error, 3 the core could not be reached.
 */
import { t } from '../i18n/index.js';
import { nativeGatewayCliSendPath, type NativeGatewayCliSendResponse, type NativeGatewaySendKind } from '../core/native-gateway-contract.js';
import { replyDeliveryFromEnv, sendCompletionHintKey } from '../services/send-completion-hint.js';

export interface NativeGatewaySendDeps {
  env: NodeJS.ProcessEnv;
  readStdin(): Promise<string>;
  readFile(path: string): string;
  /** The live turn the session's process marker names, if any. */
  sessionContext(sessionId: string): { turnId?: string; dispatchAttempt?: number } | undefined;
  /** POST to the session's core (the origin capability is added by the caller's transport). */
  post(path: string, body: Record<string, unknown>): Promise<{ status: number; json(): Promise<unknown> }>;
  out(line: string): void;
  err(line: string): void;
}

const VALUE_FLAGS = new Set(['--response-kind', '--content-file', '--title']);
const IGNORED_FLAGS = new Set(['--no-mention', '--no-quote', '--no-auto-mention']);
/** Flags that are switches, not value flags. */
const BOOLEAN_FLAGS = new Set(['--topic-post']);
const KINDS: readonly NativeGatewaySendKind[] = ['progress', 'final', 'auxiliary', 'topic_post'];

export const NATIVE_GATEWAY_SEND_HELP = [
  '用法（企业微信会话）：',
  '  botmux send "进度或答复"                       发一条纯文字消息到当前聊天',
  '  botmux send --response-kind final "完整答复"   本轮最终答复，只发一次',
  '  botmux send --response-kind auxiliary "补充"   最终答复之后的补充',
  '  botmux send --topic-post --title "标题" "正文"  在频道里开一条新帖（新任务容器），输出新帖 ID',
  '  正文也可以用 stdin（echo … | botmux send - 或 heredoc）或 --content-file <path> 传入；',
  '  --response-kind=final、--content-file=<path> 的等号形式同样支持。',
  '  只支持纯文字：附件、卡片、@ 提及、跨群发送等飞书功能在企业微信会话里不可用。',
].join('\n');

const REFUSALS: Record<string, string> = {
  final_already_sent: '本轮的最终答复已经发过（--response-kind final 每轮只能发一次）。如需补充，用 --response-kind auxiliary。',
  progress_after_final: '本轮已发出最终答复，之后不能再发进度。如需补充，用 --response-kind auxiliary。',
  turn_not_live: '本轮已经结束，消息没有发出。',
  too_long: '正文太长，请精简或分几条发送。',
  empty: '没有正文。',
};

/** Run the command; resolves to its exit code. */
export async function runNativeGatewaySend(args: string[], deps: NativeGatewaySendDeps): Promise<number> {
  if (args.includes('--help') || args.includes('-h')) {
    deps.out(NATIVE_GATEWAY_SEND_HELP);
    return 0;
  }
  const positionals: string[] = [];
  const values = new Map<string, string>();
  for (let index = 0; index < args.length; index++) {
    const arg = args[index];
    // Support both `--flag value` and `--flag=value` (the shared botmux send
    // parser accepts the equals form too; keep the two syntaxes from drifting).
    let name = arg;
    let inlineValue: string | undefined;
    if (arg.startsWith('--') && arg.includes('=')) {
      const eq = arg.indexOf('=');
      name = arg.slice(0, eq);
      inlineValue = arg.slice(eq + 1);
    }
    if (VALUE_FLAGS.has(name)) {
      let value = inlineValue;
      if (value === undefined) {
        value = args[index + 1];
        if (value === undefined) {
          deps.err(`botmux send: ${name} 需要一个值。\n${NATIVE_GATEWAY_SEND_HELP}`);
          return 2;
        }
        index++;
      }
      if (value === '') {
        deps.err(`botmux send: ${name} 的值不能为空。\n${NATIVE_GATEWAY_SEND_HELP}`);
        return 2;
      }
      values.set(name, value);
    } else if (BOOLEAN_FLAGS.has(name)) {
      values.set(name, 'true');
    } else if (IGNORED_FLAGS.has(name)) {
      continue;
    } else if (arg.startsWith('--')) {
      deps.err(`botmux send: 企业微信会话不支持 ${name}，只能发纯文字。\n${NATIVE_GATEWAY_SEND_HELP}`);
      return 2;
    } else {
      // A bare `-` is the stdin marker (as in the shared send parser); other
      // single-dash tokens stay positional so text like `-5 degrees` survives.
      positionals.push(arg);
    }
  }
  const topicPost = values.get('--topic-post') === 'true';
  const kind = (topicPost ? 'topic_post' : values.get('--response-kind') ?? 'progress') as NativeGatewaySendKind;
  if (!KINDS.includes(kind)) {
    deps.err('botmux send: --response-kind 只能是 progress、final 或 auxiliary。');
    return 2;
  }
  const contentFile = values.get('--content-file');
  let text: string;
  try {
    text = contentFile !== undefined
      ? deps.readFile(contentFile)
      : positionals.length === 1 && positionals[0] === '-'
        ? await deps.readStdin()
        : positionals.length
          ? positionals.join(' ')
          : await deps.readStdin();
  } catch {
    deps.err(`botmux send: 读不到 --content-file ${contentFile}`);
    return 2;
  }
  if (!text.trim()) {
    deps.err(`botmux send: ${REFUSALS.empty}\n${NATIVE_GATEWAY_SEND_HELP}`);
    return 2;
  }
  const sessionId = deps.env.BOTMUX_SESSION_ID;
  if (!sessionId) {
    deps.err('botmux send: 不在 botmux 会话里（缺少 BOTMUX_SESSION_ID）。');
    return 2;
  }
  const origin = deps.sessionContext(sessionId);
  const body: Record<string, unknown> = {
    // Carried in the body (the id is also in the URL) so the shared IPC helper
    // can attach the session's rotating managed-origin capability for callers
    // that cannot read the host IPC secret (sandboxed/read-isolated CLIs).
    sessionId,
    text,
    responseKind: kind,
    ...(topicPost && values.get('--title') ? { title: values.get('--title') } : {}),
    ...(origin?.turnId ? { originTurnId: origin.turnId } : {}),
    ...(origin?.dispatchAttempt !== undefined ? { originDispatchAttempt: origin.dispatchAttempt } : {}),
  };
  let response: { status: number; json(): Promise<unknown> };
  try {
    response = await deps.post(nativeGatewayCliSendPath(sessionId), body);
  } catch (error) {
    deps.err(`botmux send: 连不上本会话的 core，消息没有发出（${error instanceof Error ? error.message : String(error)}）。`);
    return 3;
  }
  let payload: Record<string, unknown> = {};
  try {
    payload = (await response.json()) as Record<string, unknown>;
  } catch { /* a non-JSON body is reported by status below */ }
  if (response.status === 403) {
    deps.err('botmux send: 会话凭证校验失败（只能在本会话正在进行的这一轮里发送），消息没有发出。');
    return 2;
  }
  if (response.status !== 200) {
    const reason = typeof payload.error === 'string' ? payload.error : `HTTP ${response.status}`;
    deps.err(`botmux send: ${REFUSALS[reason] ?? `消息没有发出（${reason}）。`}`);
    return response.status === 409 || response.status === 400 ? 2 : 1;
  }
  const outcome = (payload as unknown as NativeGatewayCliSendResponse).outcome;
  switch (outcome?.status) {
    case 'delivered': {
      if (outcome.via === 'topic_post') {
        deps.out(`✓ 已在频道发新帖（postId: ${outcome.postId}）；它已登记为工单，后续在那个帖子下回复即可继续。`);
        return 0;
      }
      deps.out(outcome.via === 'card'
        ? `✓ 已更新到本轮卡片（${kind}）`
        : `✓ 已发送到企业微信（${kind}）`);
      const hint = kind === 'topic_post'
        ? null
        : sendCompletionHintKey(kind, outcome.via === 'card', undefined, replyDeliveryFromEnv(deps.env));
      if (hint) {
        deps.out(t(hint));
      }
      return 0;
    }
    case 'rejected':
      deps.err(outcome.reason === 'rate_limited'
        ? 'botmux send: 这条没有发出。单独发送的进度和补充共用本连接的每轮上限，相邻至少间隔 10 秒。达到条数上限后本轮不能再发进度，最终答复仍可用 --response-kind final 发送。'
        : outcome.reason === 'not_allowed'
          ? 'botmux send: 这一轮已不能再发送（已停止或已无权限），消息没有发出。'
          : 'botmux send: 企业微信没有接收这条消息，消息没有发出。可以稍后再试；最终答复也可以直接写在最终输出里，由网关兜底发送。');
      return outcome.reason === 'send_failed' ? 1 : 2;
    case 'uncertain':
      deps.err('botmux send: 发送结果未确认：企业微信可能已经收到，不会自动重发。不要重复发送同一内容；如果这是最终答复，请把完整答复写在最终输出里（网关会兜底发出，可能重复一次）。');
      return 1;
    default:
      deps.err('botmux send: 网关暂时没有确认这条消息，它在本轮结束前仍可能发出。先不要重发；如果这是最终答复，请把完整答复写在最终输出里。');
      return 1;
  }
}
