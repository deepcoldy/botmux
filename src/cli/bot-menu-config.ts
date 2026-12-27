/**
 * `botmux menu print` — prints the Feishu bot custom-menu configuration table
 * (group names, item labels, commands and event keys) for manual setup in the
 * Open Platform console. The menu schema lives in core/private-chat-menu.ts so
 * the printed keys always match the event dispatcher.
 */
import {
  PRIVATE_CHAT_MENU_EVENT_KEY_PREFIX,
  PRIVATE_CHAT_MENU_GROUPS,
  privateChatMenuEventKey,
} from '../core/private-chat-menu.js';
import { BOT_MENU_EVENT } from '../setup/open-platform-automation.js';

export type BotMenuPrintLocale = 'zh' | 'en';

export interface BotMenuConfigItemDocument {
  label: string;
  command: string;
  eventKey: string;
  responseAction: 'event';
  withoutSession?: true;
  guideKey?: string;
  activeSessionGuideKey?: string;
}

export interface BotMenuConfigGroupDocument {
  id: string;
  label: string;
  items: BotMenuConfigItemDocument[];
}

export interface BotMenuConfigDocument {
  schema: 'botmux.private-chat-menu.v1';
  visibility: 'p2p_only';
  eventSubscription: typeof BOT_MENU_EVENT;
  eventKeyPrefix: string;
  responseAction: 'event';
  groups: BotMenuConfigGroupDocument[];
}

export function buildBotMenuConfigDocument(lang: BotMenuPrintLocale = 'zh'): BotMenuConfigDocument {
  return {
    schema: 'botmux.private-chat-menu.v1',
    visibility: 'p2p_only',
    eventSubscription: BOT_MENU_EVENT,
    eventKeyPrefix: PRIVATE_CHAT_MENU_EVENT_KEY_PREFIX,
    responseAction: 'event',
    groups: PRIVATE_CHAT_MENU_GROUPS.map(group => ({
      id: group.id,
      label: group.label[lang],
      items: group.commands.map(item => ({
        label: item.label[lang],
        command: item.command,
        eventKey: privateChatMenuEventKey(item.command),
        responseAction: 'event' as const,
        ...(item.withoutSession ? { withoutSession: true as const } : {}),
        ...(item.guideKey ? { guideKey: item.guideKey } : {}),
        ...(item.activeSessionGuideKey ? { activeSessionGuideKey: item.activeSessionGuideKey } : {}),
      })),
    })),
  };
}

export function renderBotMenuConfigText(lang: BotMenuPrintLocale = 'zh'): string {
  const doc = buildBotMenuConfigDocument(lang);
  const lines = lang === 'en'
    ? [
        'Botmux private-chat menu configuration',
        'Feishu Open Platform → App features → Bot → Custom menu (single chat only).',
        'This table fits the floating menu style (up to 5 top-level menus × 10 items; Feishu 7.22+). The switchable style allows only 3 × 5; reduce the table accordingly.',
        `For every item choose action "Send event" and paste its Event Key. Subscribe event ${doc.eventSubscription} (botmux also tries to add it at startup), then publish the app version.`,
        '',
      ]
    : [
        'Botmux 私聊菜单配置',
        '飞书开放平台 → 应用能力 → 机器人 → 自定义菜单（仅单聊生效）。',
        '下表按「悬浮菜单」容量生成（最多 5 个一级菜单 × 每项 10 个子菜单，需飞书 7.22+）；「可切换菜单」仅支持 3 × 5，使用前需删减。',
        `每个菜单项的动作选择「推送事件」并填入下面的 Event Key；事件订阅需包含 ${doc.eventSubscription}（botmux 启动时会尝试自动补订阅），配置后发布应用版本。`,
        '',
      ];
  for (const group of doc.groups) {
    lines.push(`【${group.label}】`);
    for (const item of group.items) {
      const notes: string[] = [];
      if (item.guideKey) notes.push(lang === 'en' ? 'explains usage' : '仅提示用法');
      if (item.activeSessionGuideKey) notes.push(lang === 'en' ? 'active session → usage guidance' : '有活跃会话时提示');
      if (item.withoutSession) notes.push(lang === 'en' ? 'works without a session' : '无会话可用');
      lines.push(`  ${item.label} | ${item.command} | ${item.eventKey}${notes.length ? ` (${notes.join('; ')})` : ''}`);
    }
    lines.push('');
  }
  return lines.join('\n').trimEnd();
}

function parseArgs(args: string[]): { ok: true; json: boolean; lang: BotMenuPrintLocale } | { ok: false; error: string } {
  let json = false;
  let lang: BotMenuPrintLocale = 'zh';
  const positional: string[] = [];
  for (let index = 0; index < args.length; index++) {
    const arg = args[index]!;
    if (arg === '--json') {
      json = true;
    } else if (arg === '--lang') {
      const value = args[++index];
      if (value !== 'zh' && value !== 'en') return { ok: false, error: '--lang 仅支持 zh 或 en' };
      lang = value;
    } else if (arg.startsWith('--lang=')) {
      const value = arg.slice('--lang='.length);
      if (value !== 'zh' && value !== 'en') return { ok: false, error: '--lang 仅支持 zh 或 en' };
      lang = value;
    } else if (arg === '--help' || arg === '-h') {
      return { ok: false, error: 'HELP' };
    } else if (!arg.startsWith('-')) {
      positional.push(arg);
    } else {
      return { ok: false, error: `未知参数 ${arg}` };
    }
  }
  if (positional.length > 1 || (positional.length === 1 && positional[0] !== 'print')) {
    return { ok: false, error: '用法：botmux menu print [--json] [--lang zh|en]' };
  }
  return { ok: true, json, lang };
}

export async function botMenuConfigCommand(args: string[]): Promise<void> {
  const parsed = parseArgs(args);
  if (!parsed.ok) {
    process.stderr.write(`${parsed.error === 'HELP' ? '用法：botmux menu print [--json] [--lang zh|en]' : parsed.error}\n`);
    if (parsed.error !== 'HELP') process.exitCode = 2;
    return;
  }
  if (parsed.json) {
    process.stdout.write(`${JSON.stringify(buildBotMenuConfigDocument(parsed.lang), null, 2)}\n`);
    return;
  }
  process.stdout.write(`${renderBotMenuConfigText(parsed.lang)}\n`);
}
