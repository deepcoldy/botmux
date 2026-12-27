import { describe, expect, it } from 'vitest';
import {
  PRIVATE_CHAT_MENU_EVENT_KEY_PREFIX,
  PRIVATE_CHAT_MENU_GROUPS,
  PRIVATE_CHAT_MENU_MAX_GROUPS,
  PRIVATE_CHAT_MENU_MAX_ITEMS_PER_GROUP,
  privateChatMenuCommands,
  privateChatMenuEventKey,
  resolvePrivateChatMenuCommand,
} from '../src/core/private-chat-menu.js';
import { commandSpec } from '../src/core/command-schema.js';
import { buildBotMenuConfigDocument, renderBotMenuConfigText } from '../src/cli/bot-menu-config.js';
import { BOT_MENU_EVENT, BOT_OPTIONAL_APP_EVENTS } from '../src/setup/open-platform-automation.js';
import { messages as zh } from '../src/i18n/zh.js';
import { messages as en } from '../src/i18n/en.js';

describe('private chat menu schema', () => {
  it('fits the Feishu custom-menu limits and maps every item to a registered command', () => {
    expect(PRIVATE_CHAT_MENU_GROUPS.length).toBeGreaterThan(0);
    expect(PRIVATE_CHAT_MENU_GROUPS.length).toBeLessThanOrEqual(PRIVATE_CHAT_MENU_MAX_GROUPS);
    const commands = new Set<string>();
    const eventKeys = new Set<string>();
    const groupIds = new Set<string>();
    for (const group of PRIVATE_CHAT_MENU_GROUPS) {
      expect(groupIds.has(group.id), `duplicate group ${group.id}`).toBe(false);
      groupIds.add(group.id);
      expect(group.label.zh.trim()).not.toBe('');
      expect(group.label.en.trim()).not.toBe('');
      expect(group.commands.length).toBeGreaterThan(0);
      expect(group.commands.length).toBeLessThanOrEqual(PRIVATE_CHAT_MENU_MAX_ITEMS_PER_GROUP);
      for (const item of group.commands) {
        expect(commands.has(item.command), `duplicate command ${item.command}`).toBe(false);
        commands.add(item.command);
        expect(item.label.zh.trim()).not.toBe('');
        expect(item.label.en.trim()).not.toBe('');
        expect(commandSpec(item.command), `menu command ${item.command} is not in command-schema`).toBeDefined();
        const eventKey = privateChatMenuEventKey(item.command);
        // Feishu application.bot.menu_v6 event_key protocol limit: 1–30 chars.
        expect(eventKey.length).toBeGreaterThan(0);
        expect(eventKey.length).toBeLessThanOrEqual(30);
        expect(eventKey.startsWith(PRIVATE_CHAT_MENU_EVENT_KEY_PREFIX)).toBe(true);
        expect(eventKeys.has(eventKey), `duplicate event key ${eventKey}`).toBe(false);
        eventKeys.add(eventKey);
        expect(resolvePrivateChatMenuCommand(eventKey)?.command).toBe(item.command);
        if (item.guideKey) {
          expect(item.guideKey in zh, `missing zh guide key ${item.guideKey}`).toBe(true);
          expect(item.guideKey in en, `missing en guide key ${item.guideKey}`).toBe(true);
        }
        if (item.activeSessionGuideKey) {
          expect(item.activeSessionGuideKey in zh, `missing zh guide key ${item.activeSessionGuideKey}`).toBe(true);
          expect(item.activeSessionGuideKey in en, `missing en guide key ${item.activeSessionGuideKey}`).toBe(true);
        }
      }
    }
    expect(commands.has('/sessions')).toBe(false);
    expect(resolvePrivateChatMenuCommand('botmux.menu.v1.unknown')).toBeUndefined();
    expect(privateChatMenuCommands()).toHaveLength(commands.size);
  });

  it('prints a console configuration document that round-trips to the same commands', () => {
    expect(BOT_OPTIONAL_APP_EVENTS).toContain(BOT_MENU_EVENT);
    const doc = buildBotMenuConfigDocument('en');
    expect(doc.visibility).toBe('p2p_only');
    expect(doc.eventSubscription).toBe(BOT_MENU_EVENT);
    expect(doc.responseAction).toBe('event');
    expect(doc.groups.map(group => group.label))
      .toEqual(PRIVATE_CHAT_MENU_GROUPS.map(group => group.label.en));
    for (const group of doc.groups) {
      for (const item of group.items) {
        expect(item.responseAction).toBe('event');
        expect(resolvePrivateChatMenuCommand(item.eventKey)?.command).toBe(item.command);
      }
    }
    const text = renderBotMenuConfigText('zh');
    for (const group of PRIVATE_CHAT_MENU_GROUPS) {
      expect(text).toContain(group.label.zh);
      for (const item of group.commands) {
        expect(text).toContain(privateChatMenuEventKey(item.command));
      }
    }
  });
});
