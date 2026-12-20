import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const mockCanOperate = vi.fn(() => true);
vi.mock('../src/im/lark/event-dispatcher.js', () => ({
  canOperate: (...args: any[]) => mockCanOperate(...args),
  extractMessageTextForRouting: (message: any) => {
    try { return JSON.parse(message.content).text ?? ''; } catch { return ''; }
  },
}));
vi.mock('../src/im/lark/message-parser.js', () => ({ stripLeadingMentions: (text: string) => text }));
const mockReply = vi.fn(async () => 'om_reply');
vi.mock('../src/im/lark/client.js', () => ({ replyMessage: (...args: any[]) => mockReply(...args) }));
vi.mock('../src/bot-registry.js', () => ({
  getBot: () => ({ config: { substituteMode: { enabled: true, targets: [{ openId: 'ou_owner' }] } } }),
}));
vi.mock('../src/i18n/index.js', () => ({ localeForBot: () => 'zh', t: (key: string) => key }));

import { tryHandlePersonalSubstituteCommand } from '../src/im/lark/personal-substitute-command.js';
import { isPersonalSubstituteChatPaused } from '../src/services/personal-substitute-state-store.js';
import { invalidateGlobalConfigCache } from '../src/global-config.js';

function event(text: string, openId = 'ou_owner', chatId = 'oc_chat') {
  return {
    sender: { sender_type: 'user', sender_id: { open_id: openId } },
    message: {
      chat_id: chatId,
      message_id: 'om_command',
      chat_type: 'group',
      message_type: 'text',
      content: JSON.stringify({ text }),
      mentions: [],
    },
  };
}

describe('personal substitute pause/resume command', () => {
  let dir: string;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'botmux-personal-command-'));
    vi.stubEnv('SESSION_DATA_DIR', join(dir, 'data'));
    vi.stubEnv('BOTMUX_GLOBAL_CONFIG_FILE', join(dir, 'config.json'));
    writeFileSync(join(dir, 'config.json'), JSON.stringify({ personalSubstitute: {
      enabled: true,
      targetBotAppId: 'cli_target',
      targets: [{ openId: 'ou_owner' }],
      pauseCommand: '/ai-pause',
      resumeCommand: '/ai-resume',
    } }));
    mockCanOperate.mockReturnValue(true);
  });
  afterEach(() => {
    vi.clearAllMocks();
    vi.unstubAllEnvs();
    rmSync(dir, { recursive: true, force: true });
  });

  it('allows only the configured owner to pause and resume the exact chat', async () => {
    expect(await tryHandlePersonalSubstituteCommand('cli_target', event('/ai-pause', 'ou_other'), 'ou_other')).toBe(true);
    expect(isPersonalSubstituteChatPaused('cli_target', 'oc_chat')).toBe(false);
    expect(mockReply.mock.calls.at(-1)?.[2]).toBe('cmd.personalSubstitute.owner_only');

    expect(await tryHandlePersonalSubstituteCommand('cli_target', event('/ai-pause'), 'ou_owner')).toBe(true);
    expect(isPersonalSubstituteChatPaused('cli_target', 'oc_chat')).toBe(true);
    expect(mockReply.mock.calls.at(-1)?.[2]).toBe('cmd.personalSubstitute.paused');

    expect(await tryHandlePersonalSubstituteCommand('cli_target', event('/ai-resume'), 'ou_owner')).toBe(true);
    expect(isPersonalSubstituteChatPaused('cli_target', 'oc_chat')).toBe(false);
    expect(mockReply.mock.calls.at(-1)?.[2]).toBe('cmd.personalSubstitute.resumed');
  });

  it('does not treat near-prefix commands or a non-target Bot as controls', async () => {
    expect(await tryHandlePersonalSubstituteCommand('cli_target', event('/ai-pause now'), 'ou_owner')).toBe(false);
    expect(await tryHandlePersonalSubstituteCommand('cli_other', event('/ai-pause'), 'ou_owner')).toBe(false);
  });

  it('takes blank pause/resume commands as disabled rather than runtime defaults', async () => {
    writeFileSync(join(dir, 'config.json'), JSON.stringify({ personalSubstitute: {
      enabled: true,
      targetBotAppId: 'cli_target',
      targets: [{ openId: 'ou_owner' }],
      pauseCommand: '',
      resumeCommand: '',
    } }));
    invalidateGlobalConfigCache();
    expect(await tryHandlePersonalSubstituteCommand('cli_target', event('/ai-pause'), 'ou_owner')).toBe(false);
    expect(await tryHandlePersonalSubstituteCommand('cli_target', event('/ai-resume'), 'ou_owner')).toBe(false);
    expect(isPersonalSubstituteChatPaused('cli_target', 'oc_chat')).toBe(false);
    expect(mockReply).not.toHaveBeenCalled();
  });

  it('never lets a per-chat resume override the configured blocklist', async () => {
    writeFileSync(join(dir, 'config.json'), JSON.stringify({ personalSubstitute: {
      enabled: true,
      targetBotAppId: 'cli_target',
      targets: [{ openId: 'ou_owner' }],
      pauseCommand: '/ai-pause',
      resumeCommand: '/ai-resume',
      excludedChats: ['oc_chat'],
    } }));
    invalidateGlobalConfigCache();
    expect(await tryHandlePersonalSubstituteCommand('cli_target', event('/ai-resume'), 'ou_owner')).toBe(true);
    expect(isPersonalSubstituteChatPaused('cli_target', 'oc_chat')).toBe(false);
    expect(mockReply.mock.calls.at(-1)?.[2]).toBe('cmd.substitute.blocked');
  });
});
