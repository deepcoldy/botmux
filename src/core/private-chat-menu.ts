/**
 * Feishu private-chat bot menu schema.
 *
 * The official custom menu is configured in the Open Platform console and
 * delivers `application.bot.menu_v6` events whose `event_key` is an arbitrary
 * string. This module is the single mapping from those event keys back to
 * existing Botmux slash commands; every entry must reference a command in
 * `command-schema.ts` (guarded by test/private-chat-menu-schema.test.ts).
 *
 * Feishu only supports custom menus in one-to-one chats. The floating form is
 * limited to 5 top-level groups × 10 items, so the schema below also enforces
 * those limits at the type/test boundary.
 */
import { commandSpec, type CommandSpec } from './command-schema.js';
import { isSilentMessageListenerSession } from './message-listener-silence.js';
import { isRemoteBackendId } from './remote-cli-ids.js';
import type { DaemonSession } from './types.js';

export const PRIVATE_CHAT_MENU_EVENT_KEY_PREFIX = 'botmux.menu.v1.';
export const PRIVATE_CHAT_MENU_MAX_GROUPS = 5;
export const PRIVATE_CHAT_MENU_MAX_ITEMS_PER_GROUP = 10;

export interface PrivateChatMenuLabel {
  readonly zh: string;
  readonly en: string;
}

export interface PrivateChatMenuCommand {
  /** Command name as registered in command-schema.ts. */
  readonly command: string;
  readonly label: PrivateChatMenuLabel;
  /**
   * Safe to run even when no active session exists (sessionless commands or
   * commands whose handler is explicitly standalone). Everything else replies
   * with the normal "requires an existing session" guidance.
   */
  readonly withoutSession?: true;
  /**
   * The menu click cannot supply arguments or needs an explicit safety step,
   * so reply with this i18n key instead of dispatching the command.
   */
  readonly guideKey?: string;
  /**
   * When an active session exists, the command has different semantics than
   * in an empty chat (currently only `/resume`, which is passed through to the
   * CLI); reply with this i18n key instead of dispatching.
   */
  readonly activeSessionGuideKey?: string;
  /**
   * CLIs where the menu item is meaningful even though `command-schema.ts`
   * names only the daemon handler's CLI. For `/btw` the daemon handler is
   * Codex App only, while Claude Code, Codex and Antigravity reach their own
   * native side-question flow through passthrough. Replaces the schema CLI
   * gate for this menu click when present. `/btw` additionally requires the
   * active session to pass `privateChatMenuBtwSessionSupported`.
   */
  readonly supportedCliIds?: readonly string[];
}

export interface PrivateChatMenuGroup {
  readonly id: string;
  readonly label: PrivateChatMenuLabel;
  readonly commands: readonly PrivateChatMenuCommand[];
}

export const PRIVATE_CHAT_MENU_GROUPS: readonly PrivateChatMenuGroup[] = [
  {
    id: 'sessions',
    label: { zh: '会话', en: 'Sessions' },
    commands: [
      { command: '/status', label: { zh: '会话状态', en: 'Session status' } },
      { command: '/repo', label: { zh: '切换仓库', en: 'Switch repository' } },
      { command: '/stop', label: { zh: '停止当前任务', en: 'Stop current task' } },
      {
        command: '/restart',
        label: { zh: '重启会话', en: 'Restart session' },
        guideKey: 'private_chat_menu.confirm_in_chat',
      },
      {
        command: '/resume',
        label: { zh: '恢复最近会话', en: 'Resume last session' },
        activeSessionGuideKey: 'private_chat_menu.resume_active',
      },
      { command: '/close', label: { zh: '关闭会话', en: 'Close session' } },
    ],
  },
  {
    id: 'models',
    label: { zh: '模型与设置', en: 'Models & settings' },
    commands: [
      { command: '/models', label: { zh: '模型列表', en: 'Models' } },
      { command: '/modelpin', label: { zh: '固定模型', en: 'Pin model' } },
      { command: '/effort', label: { zh: '思考强度', en: 'Reasoning effort' } },
      { command: '/idlecompact', label: { zh: '闲置自动压缩', en: 'Idle auto-compact' } },
      { command: '/card', label: { zh: '卡片显示', en: 'Card display' } },
      { command: '/cot', label: { zh: '思考过程', en: 'Thinking display' } },
    ],
  },
  {
    id: 'automation',
    label: { zh: '任务与自动化', en: 'Tasks & automation' },
    commands: [
      { command: '/schedule', label: { zh: '定时任务', en: 'Scheduled tasks' } },
      {
        command: '/queue',
        label: { zh: '排队消息', en: 'Queue message' },
        guideKey: 'cmd.queue.usage',
      },
      {
        command: '/btw',
        label: { zh: '侧问（/btw）', en: 'Side question (/btw)' },
        guideKey: 'daemon.codex_app_btw_usage',
        supportedCliIds: ['codex-app', 'claude-code', 'codex', 'antigravity'],
      },
      { command: '/retry', label: { zh: '重试上一步', en: 'Retry last step' } },
      { command: '/rewind', label: { zh: '回退检查点', en: 'Rewind checkpoint' } },
      { command: '/fork', label: { zh: '复制会话', en: 'Fork session' } },
    ],
  },
  {
    id: 'tools',
    label: { zh: '工具与管理', en: 'Tools & admin' },
    commands: [
      { command: '/dashboard', label: { zh: '管理面板', en: 'Dashboard' } },
      { command: '/term', label: { zh: '网页终端', en: 'Web terminal' } },
      { command: '/adopt', label: { zh: '接管外部会话', en: 'Adopt session' } },
      { command: '/skills', label: { zh: '技能管理', en: 'Skills' } },
      { command: '/botconfig', label: { zh: 'Bot 配置', en: 'Bot config' } },
      { command: '/slash', label: { zh: '斜杠命令清单', en: 'Slash commands' } },
    ],
  },
  {
    id: 'help',
    label: { zh: '帮助', en: 'Help' },
    commands: [
      { command: '/help', label: { zh: '帮助', en: 'Help' }, withoutSession: true },
      { command: '/issue', label: { zh: 'Issue 看板', en: 'Issue board' } },
      { command: '/login', label: { zh: '登录授权', en: 'Sign in' } },
      { command: '/pair', label: { zh: '配对网页', en: 'Pair web' }, withoutSession: true },
    ],
  },
];

export interface ResolvedPrivateChatMenuCommand {
  readonly command: string;
  readonly item: PrivateChatMenuCommand;
  readonly group: PrivateChatMenuGroup;
  readonly spec: CommandSpec;
}

export function privateChatMenuEventKey(command: string): string {
  return `${PRIVATE_CHAT_MENU_EVENT_KEY_PREFIX}${command.replace(/^\//, '')}`;
}

const MENU_INDEX: ReadonlyMap<string, ResolvedPrivateChatMenuCommand> = (() => {
  const index = new Map<string, ResolvedPrivateChatMenuCommand>();
  for (const group of PRIVATE_CHAT_MENU_GROUPS) {
    for (const item of group.commands) {
      const spec = commandSpec(item.command);
      if (!spec) continue;
      index.set(privateChatMenuEventKey(item.command), {
        command: item.command,
        item,
        group,
        spec,
      });
    }
  }
  return index;
})();

/** Resolve a Feishu `application.bot.menu_v6` event key to its menu command. */
export function resolvePrivateChatMenuCommand(eventKey: string): ResolvedPrivateChatMenuCommand | undefined {
  return MENU_INDEX.get(eventKey.trim());
}

export interface PrivateChatMenuBtwSessionContext {
  /** Resolved from the active session's frozen env, with the bot env fallback. */
  readonly antigravityTransport: 'terminal' | 'acp';
  readonly privateReply: boolean;
}

/**
 * Additional `/btw` menu gate for persistent session capabilities. The static
 * `supportedCliIds` list answers whether a CLI has a side-question flow; this
 * predicate answers whether the ACTIVE session's launch/transport/backend can
 * actually deliver it. Transient states (busy worker, missing native id while
 * starting, restart/transfer) deliberately stay out of this gate and retain the
 * execution path's more specific unavailable/busy response.
 *
 * Local adopted Claude/Codex panes retain their existing raw-passthrough path.
 * Codex App and Antigravity have explicit adopted-session refusals, while every
 * remote backend lacks the local side-question input surface.
 */
export function privateChatMenuBtwSessionSupported(
  ds: DaemonSession,
  context: PrivateChatMenuBtwSessionContext,
): boolean {
  const cliId = ds.session.cliLaunchSnapshot?.cliId ?? ds.session.cliId;
  const backendType = ds.initConfig?.backendType ?? ds.session.backendType;
  if (backendType !== undefined && isRemoteBackendId(backendType)) return false;

  const adopted = !!(ds.adoptedFrom || ds.session.adoptedFrom || ds.initConfig?.adoptMode);
  switch (cliId) {
    case 'codex-app':
      return !adopted
        && !ds.session.principalLane
        && !context.privateReply
        && !isSilentMessageListenerSession(ds.session);
    case 'codex':
      // Adopt re-forks can inherit the bot's RPC preference, but RPC eligibility
      // excludes adoptMode; the adopted local pane still uses raw passthrough.
      return adopted || ds.initConfig?.codexRpcInput !== true;
    case 'antigravity':
      return context.antigravityTransport === 'terminal'
        && !adopted
        && ds.initConfig?.sandbox !== 'scratch'
        && !ds.session.principalLane
        && !context.privateReply;
    default:
      return true;
  }
}
