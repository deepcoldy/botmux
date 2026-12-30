import { lstatSync, realpathSync } from 'node:fs';
import { isAbsolute, relative, resolve, sep } from 'node:path';
import { normalizeHistoryReadFilters } from './history-read-options.js';
import {
  executePersonalSubstituteNativeGroupRead,
  type PersonalSubstituteNativeGroupContext,
  type PersonalSubstituteNativeGroupReadDeps,
} from './personal-substitute-native-group-read.js';
import { readCurrentChatReadOnlyInfo, type ChatReadOnlyInfoOptions } from './chat-read-only.js';
import { substituteReadOnlyAttachmentsRoot } from './substitute-read-only-files.js';
import {
  HOST_CHAT_INFO_TOOL,
  HOST_HISTORY_TOOL,
  HOST_QUOTED_TOOL,
  type HostSessionReadToolName,
} from './plugins/mcp/session-read-tools.js';
import type {
  RemoteRunnerSessionToolAttachment,
  RemoteRunnerSessionToolHostCapabilities,
  RemoteRunnerSessionToolRequest,
  RemoteRunnerSessionToolResult,
} from '../adapters/backend/remote-runner-protocol.js';

export interface SubstituteSessionReadResult {
  text: string;
  isError?: boolean;
}

export interface SubstituteSessionReadContext {
  sessionId: string;
  chatId: string;
  larkAppId: string;
  dataDir: string;
  /** Authenticated owner user-token context for a native group whose Bot is not
   * a chat member. Presence selects the direct user-token reader; no tool in
   * that mode may fall back to the Bot-backed host reader. */
  nativeGroup?: PersonalSubstituteNativeGroupContext;
}

export interface SubstituteSessionReadDeps {
  assertCurrent: () => void;
  runSessionTool: (
    request: Extract<RemoteRunnerSessionToolRequest, { tool: 'history' | 'quoted' }>,
    attachmentTransfer?: RemoteRunnerSessionToolHostCapabilities['attachmentTransfer'],
  ) => Promise<RemoteRunnerSessionToolResult>;
  readChatInfo?: (appId: string, chatId: string, options: ChatReadOnlyInfoOptions) => Promise<unknown>;
  nativeGroup?: PersonalSubstituteNativeGroupReadDeps;
}

class InputError extends Error {
  constructor(readonly code: string, message: string) { super(message); }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

function success(value: unknown): SubstituteSessionReadResult {
  return { text: JSON.stringify(value) };
}

function failure(code: string, message: string, extra: Record<string, unknown> = {}): SubstituteSessionReadResult {
  return { isError: true, text: JSON.stringify({ ...extra, error: { code, message: message.slice(0, 1000) } }) };
}

function checkedArguments(raw: unknown, allowed: readonly string[]): Record<string, unknown> {
  if (!isRecord(raw)) throw new InputError('invalid_arguments', 'Tool arguments must be an object.');
  for (const selector of ['sessionId', 'session_id', 'chatId', 'chat_id', 'larkAppId', 'lark_app_id', 'appId', 'app_id']) {
    if (Object.hasOwn(raw, selector)) throw new InputError('session_context_forbidden', `${selector} is host-fixed and cannot be supplied.`);
  }
  const unknown = Object.keys(raw).filter(key => !allowed.includes(key));
  if (unknown.length) throw new InputError('invalid_arguments', `Unknown argument: ${unknown[0]}`);
  return raw;
}

function optionalBoolean(args: Record<string, unknown>, key: string): boolean | undefined {
  const value = args[key];
  if (value !== undefined && typeof value !== 'boolean') throw new InputError('invalid_arguments', `${key} must be boolean.`);
  return value as boolean | undefined;
}

function boundedLimit(raw: unknown, key: string): number | undefined {
  if (raw === undefined) return undefined;
  if (!Number.isInteger(raw) || (raw as number) < 1) throw new InputError('invalid_arguments', `${key} must be a positive integer.`);
  return Math.min(raw as number, 100);
}

function parseOutput(stdout: string): Record<string, unknown> {
  let value: unknown;
  try { value = JSON.parse(stdout); } catch { throw new Error('host session reader returned non-JSON output'); }
  if (!isRecord(value)) throw new Error('host session reader returned an invalid result');
  return value;
}

function runnerFailure(result: RemoteRunnerSessionToolResult, code: string, messageId?: string): SubstituteSessionReadResult {
  const detail = result.outcome === 'completed'
    ? result.stderr.trim() || result.stdout.trim() || `Host reader exited ${result.exitCode}.`
    : result.message;
  return failure(result.outcome === 'completed' ? code : result.code, detail,
    messageId ? { messageId } : {});
}

async function history(args: unknown, context: SubstituteSessionReadContext, deps: SubstituteSessionReadDeps): Promise<SubstituteSessionReadResult> {
  const input = checkedArguments(args, ['scope', 'view', 'limit', 'query', 'type', 'since', 'until', 'withCardJson']);
  if (input.scope !== undefined && !['thread', 'ambient', 'chat'].includes(String(input.scope))) {
    throw new InputError('invalid_arguments', 'scope must be thread, ambient, or chat; omit it for the session default.');
  }
  if (input.type !== undefined && typeof input.type !== 'string') throw new InputError('invalid_arguments', 'type must be a comma-separated string.');
  const filters = normalizeHistoryReadFilters({
    ...(input.view !== undefined ? { view: input.view } : {}),
    ...(input.query !== undefined ? { query: input.query } : {}),
    ...(input.type !== undefined ? { types: input.type.split(',').map(value => value.trim()).filter(Boolean) } : {}),
    ...(input.since !== undefined ? { since: input.since } : {}),
    ...(input.until !== undefined ? { until: input.until } : {}),
    ...(input.withCardJson !== undefined ? { withCardJson: input.withCardJson } : {}),
  });
  if (!filters) throw new InputError('invalid_arguments', 'Invalid history filters.');
  const limit = boundedLimit(input.limit, 'limit');
  const result = await deps.runSessionTool({
    tool: 'history',
    ...(input.scope !== undefined ? { scope: input.scope as 'thread' | 'ambient' | 'chat' } : {}),
    ...(limit !== undefined ? { limit } : {}),
    ...filters,
  });
  deps.assertCurrent();
  if (result.outcome !== 'completed' || result.exitCode !== 0) return runnerFailure(result, 'history_read_failed');
  const value = parseOutput(result.stdout);
  if (value.sessionId !== context.sessionId || value.chatId !== context.chatId) {
    throw new Error('host history result crossed the frozen session/chat boundary');
  }
  // The child is already launched with Dashboard-private history disabled. Keep
  // a second output-side guard so a stale/buggy reader can never release it.
  const historyMessages = value.messages;
  if (Array.isArray(historyMessages)) {
    const publicMessages = historyMessages.filter(message => !isRecord(message)
      || message.source !== 'dashboard' && message.visibility !== 'private');
    value.messages = publicMessages;
    value.total = publicMessages.length;
  }
  delete value.dashboardError;
  // CLI-specific shell hints are intentionally not fed back into a Bash-less
  // substitute. The structured scope/ambient fields retain the read semantics.
  value.rangeHint = '仅返回当前宿主锁定群/话题的飞书记录；需要定向全文或附件时调用 botmux_quoted。';
  if (Object.hasOwn(value, 'hint')) value.hint = '使用 botmux_quoted 定向读取全文、卡片 JSON 或受控附件；不要使用 Bash 或本地队列文件。';
  return success(value);
}

function exposeHostFileAttachments(
  value: Record<string, unknown>,
  attachments: readonly RemoteRunnerSessionToolAttachment[] | undefined,
  root: string,
): void {
  if (!attachments?.length) return;
  const byPlaceholder = new Map(attachments.map(attachment => [attachment.placeholder, attachment]));
  const holders: Record<string, unknown>[] = [];
  if (Array.isArray(value.attachments)) holders.push(value);
  if (Array.isArray(value.messages)) {
    for (const message of value.messages) if (isRecord(message) && Array.isArray(message.attachments)) holders.push(message);
  }
  const canonicalRoot = realpathSync(root);
  for (const holder of holders) {
    for (const raw of holder.attachments as unknown[]) {
      if (!isRecord(raw) || typeof raw.path !== 'string') continue;
      const attachment = byPlaceholder.get(raw.path);
      if (!attachment || !('hostFile' in attachment)) throw new Error('quoted attachment used an unapproved transfer');
      const relativeName = attachment.hostFile.path;
      if (!relativeName || isAbsolute(relativeName) || relativeName.includes('\\') || relativeName.includes('\0')) {
        throw new Error('quoted attachment escaped the session download root');
      }
      const path = resolve(root, ...relativeName.split('/'));
      const rel = relative(root, path);
      if (!rel || rel === '..' || rel.startsWith(`..${sep}`) || isAbsolute(rel)) {
        throw new Error('quoted attachment escaped the session download root');
      }
      const info = lstatSync(path);
      const canonical = realpathSync(path);
      const canonicalRel = relative(canonicalRoot, canonical);
      if (info.isSymbolicLink() || !info.isFile() || canonicalRel === '..' || canonicalRel.startsWith(`..${sep}`) || isAbsolute(canonicalRel)) {
        throw new Error('quoted attachment failed final containment validation');
      }
      raw.path = path;
      raw.sizeBytes = attachment.hostFile.sizeBytes;
      raw.sha256 = attachment.hostFile.sha256;
    }
  }
  if (JSON.stringify(value).includes('botmux-session-tool://')) throw new Error('quoted attachment placeholder was not materialized');
}

async function quoted(args: unknown, context: SubstituteSessionReadContext, deps: SubstituteSessionReadDeps): Promise<SubstituteSessionReadResult> {
  const input = checkedArguments(args, ['messageIds', 'download', 'raw']);
  const rawIds = typeof input.messageIds === 'string' ? [input.messageIds] : input.messageIds;
  if (!Array.isArray(rawIds) || rawIds.length < 1 || rawIds.length > 4
    || rawIds.some(id => typeof id !== 'string' || id.length > 256 || !/^om_[A-Za-z0-9_-]+$/.test(id))) {
    throw new InputError('invalid_arguments', 'messageIds must contain one to four valid om_ message ids.');
  }
  const messageIds = [...new Set(rawIds as string[])];
  const download = optionalBoolean(input, 'download') ?? false;
  const raw = optionalBoolean(input, 'raw') ?? false;
  const messages: unknown[] = [];
  const errors: { messageId: string; error: { code: string; message: string } }[] = [];
  for (const messageId of messageIds) {
    deps.assertCurrent();
    const result = await deps.runSessionTool(
      { tool: 'quoted', messageId, download, ...(raw ? { raw: true } : {}) },
      download ? 'host_file' : undefined,
    );
    deps.assertCurrent();
    if (result.outcome !== 'completed' || result.exitCode !== 0) {
      const failed = runnerFailure(result, 'quoted_read_failed', messageId);
      errors.push({ messageId, error: JSON.parse(failed.text).error });
      if (messageIds.length === 1) return failed;
      continue;
    }
    const value = parseOutput(result.stdout);
    if (value.messageId !== messageId || value.chatId !== undefined && value.chatId !== context.chatId) {
      throw new Error('quoted result identity differs from the requested current-chat message');
    }
    if (download) exposeHostFileAttachments(value, result.attachments, substituteReadOnlyAttachmentsRoot(context.dataDir, context.sessionId));
    if (value.needLogin === true) {
      value.attachmentError = {
        code: 'user_authorization_required',
        message: '附件需要用户授权；未执行未授权写操作。可重试授权，或以 download=false 仅读取消息与资源描述。',
      };
    }
    messages.push(value);
  }
  deps.assertCurrent();
  if (messageIds.length === 1) return success(messages[0]);
  return {
    ...(errors.length ? { isError: true } : {}),
    text: JSON.stringify({
      sessionId: context.sessionId,
      chatId: context.chatId,
      messages,
      errors,
      requestedCount: messageIds.length,
      total: messages.length,
      incomplete: errors.length > 0,
    }),
  };
}

async function chatInfo(args: unknown, context: SubstituteSessionReadContext, deps: SubstituteSessionReadDeps): Promise<SubstituteSessionReadResult> {
  const input = checkedArguments(args, ['memberLimit', 'pageToken']);
  if (input.pageToken !== undefined && (typeof input.pageToken !== 'string' || !input.pageToken || input.pageToken.length > 4096)) {
    throw new InputError('invalid_arguments', 'pageToken must be a bounded opaque string.');
  }
  const memberLimit = boundedLimit(input.memberLimit, 'memberLimit');
  const reader = deps.readChatInfo ?? readCurrentChatReadOnlyInfo;
  const value = await reader(context.larkAppId, context.chatId, {
    ...(memberLimit !== undefined ? { memberLimit } : {}),
    ...(input.pageToken !== undefined ? { pageToken: input.pageToken as string } : {}),
  });
  deps.assertCurrent();
  if (!isRecord(value) || value.chatId !== context.chatId) throw new Error('chat info result crossed the frozen chat boundary');
  return success({ sessionId: context.sessionId, ...value });
}

/** Execute a closed built-in operation with only host-frozen context. The
 * caller separately proves the live execution before dispatch and before result
 * release; assertCurrent extends that fence through multi-step reads. */
export async function executeSubstituteSessionReadTool(input: {
  tool: HostSessionReadToolName;
  arguments: unknown;
  context: SubstituteSessionReadContext;
  deps: SubstituteSessionReadDeps;
}): Promise<SubstituteSessionReadResult> {
  input.deps.assertCurrent();
  try {
    if (input.context.nativeGroup) {
      return await executePersonalSubstituteNativeGroupRead({
        tool: input.tool,
        arguments: input.arguments,
        context: input.context as SubstituteSessionReadContext & { nativeGroup: PersonalSubstituteNativeGroupContext },
        assertCurrent: input.deps.assertCurrent,
      }, input.deps.nativeGroup);
    }
    switch (input.tool) {
      case HOST_HISTORY_TOOL: return await history(input.arguments, input.context, input.deps);
      case HOST_QUOTED_TOOL: return await quoted(input.arguments, input.context, input.deps);
      case HOST_CHAT_INFO_TOOL: return await chatInfo(input.arguments, input.context, input.deps);
    }
  } catch (error) {
    if (error instanceof InputError) return failure(error.code, error.message);
    return failure('session_read_failed', error instanceof Error ? error.message : String(error));
  }
}
