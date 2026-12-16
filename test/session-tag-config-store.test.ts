import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../src/bot-registry.js', () => ({ getBot: vi.fn() }));
vi.mock('../src/services/config-store.js', () => ({ rmwBotEntry: vi.fn() }));

import { getBot } from '../src/bot-registry.js';
import { rmwBotEntry } from '../src/services/config-store.js';
import { updateSessionTagConfig } from '../src/services/session-tag-config-store.js';

const getBotMock = vi.mocked(getBot);
const rmwBotEntryMock = vi.mocked(rmwBotEntry);

describe('updateSessionTagConfig', () => {
  const bot = { config: {} as { sessionTag?: unknown } };
  beforeEach(() => {
    vi.clearAllMocks();
    bot.config = {};
    getBotMock.mockReturnValue(bot);
    rmwBotEntryMock.mockImplementation(async (_id, mutate) => {
      const entry: Record<string, unknown> = {};
      const out = await mutate(entry);
      return { ok: true, result: out.result, entry };
    });
  });

  it('preserves disabled command drafts without executing them', async () => {
    const result = await updateSessionTagConfig('app_1', {
      enabled: false, optionsCommand: 'python3 "unfinished', submitCommand: '',
    });
    expect(result).toEqual({ ok: true, config: { enabled: false, optionsCommand: 'python3 "unfinished', submitCommand: '' } });
    expect(bot.config.sessionTag).toEqual({ enabled: false, optionsCommand: 'python3 "unfinished', submitCommand: '' });
    expect(rmwBotEntryMock).toHaveBeenCalledOnce();
  });

  it('validates both command paths before enabling and hot-applies a valid save', async () => {
    const config = {
      enabled: true,
      optionsCommand: 'python3 /opt/tag.py options',
      submitCommand: 'python3 /opt/tag.py submit',
      timeoutMs: 5000,
    };
    await expect(updateSessionTagConfig('app_1', config)).resolves.toEqual({ ok: true, config });
    expect(bot.config.sessionTag).toEqual(config);
  });

  it('rejects incomplete or unparsable enabled commands before any write', async () => {
    expect(await updateSessionTagConfig('app_1', { enabled: true, optionsCommand: 'x', submitCommand: '' }))
      .toEqual({ ok: false, reason: 'invalid_session_tag' });
    expect(await updateSessionTagConfig('app_1', {
      enabled: true, optionsCommand: 'python3 "unterminated', submitCommand: 'true',
    })).toEqual({ ok: false, reason: 'invalid_session_tag_command' });
    expect(rmwBotEntryMock).not.toHaveBeenCalled();
  });

  it('preserves an existing relatedTopicsHint when a save omits that field', async () => {
    bot.config.sessionTag = {
      enabled: true, optionsCommand: 'old-options', submitCommand: 'old-submit', timeoutMs: 4000, relatedTopicsHint: true,
    };
    const result = await updateSessionTagConfig('app_1', {
      enabled: true, optionsCommand: 'new-options', submitCommand: 'new-submit', timeoutMs: 5000,
    });
    expect(result).toMatchObject({ ok: true, config: {
      optionsCommand: 'new-options', submitCommand: 'new-submit', timeoutMs: 5000, relatedTopicsHint: true,
    } });
    expect(bot.config.sessionTag).toMatchObject({ relatedTopicsHint: true });

    const disabled = await updateSessionTagConfig('app_1', {
      enabled: true, optionsCommand: 'new-options', submitCommand: 'new-submit', relatedTopicsHint: false,
    });
    expect(disabled).toMatchObject({ ok: true });
    expect(bot.config.sessionTag).not.toHaveProperty('relatedTopicsHint');
  });
});
