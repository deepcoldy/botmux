import type { ChatMode } from '../im/lark/client.js';
import {
  getGroupContextSettings,
  setGroupContextSettings,
  type GroupContextSettings,
} from '../services/group-context-settings-store.js';

export type GroupContextSlashAction = 'on' | 'on-demand' | 'strict' | 'off' | 'status';

export type GroupContextSlashParseResult =
  | { ok: true; action: GroupContextSlashAction }
  | { ok: false; error: 'usage' }
  | { ok: false; error: 'unexpected_arguments'; detail: string };

export type GroupContextSlashResult =
  | { kind: 'status'; settings: GroupContextSettings }
  | {
      kind: 'updated';
      enabled: boolean;
      changed: boolean;
      settings: GroupContextSettings;
    }
  | {
      kind: 'error';
      error:
        | 'usage'
        | 'unexpected_arguments'
        | 'invalid_chat'
        | 'chat_lookup_failed'
        | 'settings_changed'
        | 'group_required'
        | 'no_owner'
        | 'not_admin';
      detail?: string;
    };

export interface GroupContextSlashInput {
  content: string;
  larkAppId: string;
  chatId: string;
  senderId?: string;
  senderIsBot: boolean;
  resolvedAllowedUsers: readonly string[];
}

export interface GroupContextSlashDeps {
  dataDir: string;
  currentAllowedUsers?: () => readonly string[];
  getChatMode(larkAppId: string, chatId: string): Promise<ChatMode | 'unknown'>;
}

export function parseGroupContextSlashCommand(content: string): GroupContextSlashParseResult {
  const match = content.trim().match(/^\/context-sharing(?:\s+(.+))?$/iu);
  if (!match?.[1]) return { ok: false, error: 'usage' };
  const tokens = match[1].trim().split(/\s+/u);
  const action = tokens[0]!.toLowerCase();
  if (tokens.length > 1) {
    return { ok: false, error: 'unexpected_arguments', detail: tokens.slice(1).join(' ') };
  }
  if (action !== 'on' && action !== 'on-demand' && action !== 'strict' && action !== 'off' && action !== 'status') {
    return { ok: false, error: 'usage' };
  }
  return { ok: true, action };
}

export async function runGroupContextSlashCommand(
  input: GroupContextSlashInput,
  deps: GroupContextSlashDeps,
): Promise<GroupContextSlashResult> {
  const parsed = parseGroupContextSlashCommand(input.content);
  if (!parsed.ok) {
    return parsed.error === 'unexpected_arguments'
      ? { kind: 'error', error: parsed.error, detail: parsed.detail }
      : { kind: 'error', error: parsed.error };
  }
  if (!/^oc_[a-zA-Z0-9_-]+$/.test(input.chatId)) {
    return { kind: 'error', error: 'invalid_chat' };
  }

  // This changes what every managed bot may receive from the group. Use the
  // same fail-closed administrator source as /project: resolvedAllowedUsers
  // must be non-empty and contain the human sender. Talk grants and bot peers
  // are deliberately insufficient.
  if (input.resolvedAllowedUsers.length === 0) {
    return { kind: 'error', error: 'no_owner' };
  }
  if (input.senderIsBot || !input.senderId || !input.resolvedAllowedUsers.includes(input.senderId)) {
    return { kind: 'error', error: 'not_admin' };
  }

  const current = getGroupContextSettings(input.larkAppId, input.chatId, deps.dataDir);
  const senderId = input.senderId;
  const stillAdmin = () => (deps.currentAllowedUsers?.() ?? input.resolvedAllowedUsers).includes(senderId);
  let mode: ChatMode | 'unknown';
  try {
    mode = await deps.getChatMode(input.larkAppId, input.chatId);
  } catch {
    return { kind: 'error', error: 'chat_lookup_failed' };
  }
  if (mode === 'unknown') return { kind: 'error', error: 'chat_lookup_failed' };
  if (mode === 'p2p') return { kind: 'error', error: 'group_required' };

  if (parsed.action === 'status') {
    if (!stillAdmin()) return { kind: 'error', error: 'not_admin' };
    return {
      kind: 'status',
      settings: getGroupContextSettings(input.larkAppId, input.chatId, deps.dataDir),
    };
  }

  const enabled = parsed.action !== 'off';
  const patch = enabled ? { enabled, allowHistoryLookup: parsed.action !== 'strict' } : { enabled };
  const revoked = new Error('not_admin');
  const stale = new Error('settings_changed');
  let settings: GroupContextSettings;
  try {
    settings = await setGroupContextSettings(input.chatId, patch, deps.dataDir, {
      actingAppId: input.larkAppId,
      beforeWrite(previous) {
        if (!stillAdmin()) throw revoked;
        if (previous.enabled !== current.enabled || previous.allowHistoryLookup !== current.allowHistoryLookup
          || previous.progressGeneration !== current.progressGeneration) throw stale;
      },
    });
  } catch (error) {
    if (error === revoked) return { kind: 'error', error: 'not_admin' };
    if (error === stale) return { kind: 'error', error: 'settings_changed' };
    throw error;
  }
  return {
    kind: 'updated',
    enabled,
    changed: current.enabled !== enabled || !!current.allowHistoryLookup !== !!settings.allowHistoryLookup,
    settings,
  };
}
