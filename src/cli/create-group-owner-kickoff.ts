/** Narrow owner-kickoff protocol used by create-group. Transport/authentication
 * stays in the existing Steward session IPC and CLI runner; this module owns
 * only stable request construction and sanitized result handling. */

export interface OwnerKickoffMention {
  botName: string;
  name: string;
}

export function createGroupOwnerKickoffRequestId(chatId: string): string {
  return `create-group:${chatId}:kickoff-v1`;
}

export function createGroupOwnerKickoffMention(targetBotName?: string): OwnerKickoffMention[] {
  const name = targetBotName?.trim();
  return name ? [{ botName: name, name }] : [];
}

export type OwnerKickoffPreflightResult =
  | { ok: true; ownerUnionId: string }
  | { ok: false; error: string };

/** Resolve the display name from the target app's own live credentials. The
 * cached bots-info name is only a discovery hint, never the @ identity. */
export async function fetchCreateGroupOwnerTargetName(
  targetLarkAppId: string,
  deps: { fetchProfile(appId: string): Promise<{ openId: string; name?: string }> },
): Promise<string> {
  const profile = await deps.fetchProfile(targetLarkAppId);
  if (!/^ou_[A-Za-z0-9_-]{1,160}$/.test(profile.openId)) {
    throw new Error('target_bot_identity_unavailable');
  }
  const name = profile.name?.trim() ?? '';
  if (!name || name.length > 200 || /[\r\n\0]/.test(name)) {
    throw new Error('target_bot_display_name_unavailable');
  }
  return name;
}

export async function preflightCreateGroupOwnerKickoff(
  input: { prompt: string; targetBotName?: string },
  deps: { post(body: Record<string, unknown>): Promise<Response> },
): Promise<OwnerKickoffPreflightResult> {
  try {
    const response = await deps.post({
      action: 'check-send-as-owner',
      text: input.prompt,
      mentions: createGroupOwnerKickoffMention(input.targetBotName),
    });
    const body = await response.json().catch(() => ({})) as Record<string, unknown>;
    const ownerUnionId = typeof body.ownerUnionId === 'string' ? body.ownerUnionId : '';
    if (response.ok && body.ok === true && body.authorized === true
      && /^on_[A-Za-z0-9_-]{1,125}$/.test(ownerUnionId)) {
      return { ok: true, ownerUnionId };
    }
    const authenticatedButOwnerless = response.ok && body.ok === true && body.authorized === true;
    const code = authenticatedButOwnerless ? 'owner_union_id_required'
      : typeof body.error === 'string' && /^[a-z][a-z0-9_:-]{0,127}$/.test(body.error)
        ? body.error : `http_${response.status}`;
    const authorizeUrl = typeof body.authorizeUrl === 'string' ? `\n授权页：${body.authorizeUrl}` : '';
    return {
      ok: false,
      error: `--kickoff-as-owner 前置校验失败（未创建群或 worktree）：${code}${authorizeUrl}`,
    };
  } catch (error) {
    const code = error instanceof Error && /^[a-z][a-z0-9_:-]{0,127}$/.test(error.message)
      ? error.message : 'steward_ipc_unavailable';
    return {
      ok: false,
      error: `--kickoff-as-owner 前置校验失败（未创建群或 worktree）：${code}；请在支持 send-as-owner 的管家会话内运行，并完成 im:message.send_as_user 与 Bot @ 所需的 im:chat.members:read 授权。`,
    };
  }
}

export type OwnerKickoffSendResult =
  | { ok: true; messageId: string; clientRequestId: string; replayed: boolean }
  | { ok: false; error: string; clientRequestId: string };

export async function sendCreateGroupOwnerKickoff(
  input: {
    chatId: string;
    prompt: string;
    targetBotName?: string;
    expectedBinding?: { larkAppId: string; workingDir: string };
  },
  deps: { run(argv: string[]): Promise<{ code: number; stdout: string }> },
): Promise<OwnerKickoffSendResult> {
  const clientRequestId = createGroupOwnerKickoffRequestId(input.chatId);
  const mentions = createGroupOwnerKickoffMention(input.targetBotName);
  const argv = [
    'send-as-owner', '--chat-id', input.chatId,
    ...mentions.flatMap(mention => ['--mention', `bot:${mention.botName}`]),
    ...(input.expectedBinding ? [
      '--expect-binding-app', input.expectedBinding.larkAppId,
      '--expect-binding-dir', input.expectedBinding.workingDir,
    ] : []),
    '--text', input.prompt, '--client-request-id', clientRequestId, '--json',
  ];
  let code: number;
  let stdout: string;
  try {
    ({ code, stdout } = await deps.run(argv));
  } catch (error) {
    return {
      ok: false,
      clientRequestId,
      error: `owner kickoff 调用失败: ${error instanceof Error ? error.message : String(error)}；结果可能不确定，不得改用 creator bot 补发。`,
    };
  }
  let body: Record<string, unknown> = {};
  try {
    const parsed = JSON.parse(stdout) as unknown;
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) body = parsed as Record<string, unknown>;
  } catch { /* handled as an uncertain send below */ }
  if (code === 0 && body.ok === true && typeof body.messageId === 'string' && body.messageId) {
    return {
      ok: true, messageId: body.messageId, clientRequestId, replayed: body.replayed === true,
    };
  }
  const errorCode = typeof body.error === 'string' ? body.error : 'steward_ipc_unavailable';
  const authorizeUrl = typeof body.authorizeUrl === 'string' ? `；授权页：${body.authorizeUrl}` : '';
  const uncertain = body.outcomeUnknown === true || !body || typeof body.error !== 'string';
  return {
    ok: false,
    clientRequestId,
    error: `${errorCode}${authorizeUrl}；幂等键：${clientRequestId}`
      + (uncertain ? '；结果不确定，重试必须沿用该键，不得改用 creator bot 补发' : ''),
  };
}
