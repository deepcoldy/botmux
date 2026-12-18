/**
 * `/botconfig` 交互卡片：usageDisplay 是三态枚举,经 config_set 选项写入,
 * coerce 校验枚举值并即时落盘 + 同步内存 config。
 */
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('@larksuiteoapi/node-sdk', () => {
  class FakeClient { constructor(public opts: Record<string, unknown>) {} }
  return { Client: FakeClient };
});

import * as registry from '../src/bot-registry.js';
import * as handler from '../src/im/lark/card-handler.js';

const deps = {
  activeSessions: new Map(),
  sessionReply: vi.fn(async () => 'om_reply'),
  lastRepoScan: new Map(),
} as any;

let root: string;
let configPath: string;

async function fresh() {
  registry.__testOnly_resetBotRegistry();
  registry.loadBotConfigs().forEach(cfg => registry.registerBot(cfg));
  return { registry, handler };
}

beforeEach(() => {
  registry.__testOnly_resetBotRegistry();
  root = mkdtempSync(join(tmpdir(), 'botmux-card-config-'));
  configPath = join(root, 'bots.json');
  writeFileSync(configPath, JSON.stringify([{
    larkAppId: 'app_config',
    larkAppSecret: 'secret',
    cliId: 'claude-code',
    allowedUsers: ['ou_owner'],
  }], null, 2));
  vi.stubEnv('BOTS_CONFIG', configPath);
});

afterEach(() => {
  registry.__testOnly_resetBotRegistry();
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  rmSync(root, { recursive: true, force: true });
});

describe('/botconfig usageDisplay enum', () => {
  it('config_set writes a non-default usageDisplay (footer) and syncs runtime config', async () => {
    const { registry, handler } = await fresh();
    const result = await handler.handleCardAction({
      operator: { open_id: 'ou_owner' },
      action: {
        value: {
          action: 'config_set',
          field: 'usageDisplay',
          loc: 'en',
        },
        option: 'footer',
      },
    }, deps, 'app_config');

    expect(result?.toast).toMatchObject({
      type: 'success',
      content: '✓ usageDisplay = footer',
    });
    expect(JSON.parse(readFileSync(configPath, 'utf-8'))[0].usageDisplay).toBe('footer');
    expect(registry.getBot('app_config').config.usageDisplay).toBe('footer');
  });

  it('config_set rejects an invalid usageDisplay value', async () => {
    const { registry, handler } = await fresh();
    const result = await handler.handleCardAction({
      operator: { open_id: 'ou_owner' },
      action: {
        value: { action: 'config_set', field: 'usageDisplay', loc: 'en' },
        option: 'nonsense',
      },
    }, deps, 'app_config');

    expect(result?.toast?.type).toBe('error');
    // Unchanged on disk / in memory.
    expect(JSON.parse(readFileSync(configPath, 'utf-8'))[0].usageDisplay).toBeUndefined();
    expect(registry.getBot('app_config').config.usageDisplay).toBeUndefined();
  });
});

describe('/botconfig CLI change with incompatible effort', () => {
  it.each(['zh', 'en'])('gives an actionable recovery command without changing config (%s)', async loc => {
    const config = JSON.parse(readFileSync(configPath, 'utf8'));
    config[0].reasoningEffort = 'high';
    writeFileSync(configPath, JSON.stringify(config));
    const before = readFileSync(configPath, 'utf8');
    const { registry, handler } = await fresh();
    const result = await handler.handleCardAction({
      operator: { open_id: 'ou_owner' },
      action: {
        value: { action: 'config_set', field: 'cli', loc },
        option: 'minimax',
      },
    }, deps, 'app_config');
    expect(result?.toast?.type).toBe('warning');
    // The command is a recovery action, not a snapshot of translated prose.
    expect(result?.toast?.content).toContain('/botconfig unset reasoningEffort');
    expect(readFileSync(configPath, 'utf8')).toBe(before);
    expect(registry.getBot('app_config').config).toMatchObject({ cliId: 'claude-code', reasoningEffort: 'high' });
  });
});

describe('/botconfig model change with incompatible effort', () => {
  it.each(['zh', 'en'])('keeps config and points at the effort reset instead of the raw reason (%s)', async loc => {
    const config = JSON.parse(readFileSync(configPath, 'utf8'));
    Object.assign(config[0], { cliId: 'minimax', model: 'MiniMax-M3.1-Flash#thinking', reasoningEffort: 'xhigh' });
    writeFileSync(configPath, JSON.stringify(config));
    const before = readFileSync(configPath, 'utf8');
    const { registry, handler } = await fresh();
    const result = await handler.handleCardAction({
      operator: { open_id: 'ou_owner' },
      action: { value: { action: 'config_set', field: 'model', loc }, option: 'MiniMax-M3' },
    }, deps, 'app_config');
    expect(result?.toast?.type).toBe('warning');
    expect(result?.toast?.content).toContain('/botconfig unset reasoningEffort');
    expect(result?.toast?.content).not.toContain('reasoning_effort_not_supported_by_model');
    expect(readFileSync(configPath, 'utf8')).toBe(before);
    expect(registry.getBot('app_config').config).toMatchObject({ model: 'MiniMax-M3.1-Flash#thinking', reasoningEffort: 'xhigh' });
  });

  it('refreshes the card without exposing the internal reason on a picker precondition conflict', async () => {
    const { registry, handler } = await fresh();
    const config = JSON.parse(readFileSync(configPath, 'utf8'));
    config[0].allowedUsers = ['ou_other'];
    writeFileSync(configPath, JSON.stringify(config));
    const before = readFileSync(configPath, 'utf8');

    const result = await handler.handleCardAction({
      operator: { open_id: 'ou_owner' },
      action: { value: { action: 'config_set', field: 'model', loc: 'en' }, option: 'sonnet' },
    }, deps, 'app_config');

    expect(result?.toast?.type).toBe('warning');
    expect(result?.toast?.content).not.toContain('config_selection_changed');
    expect(result?.card?.data?.elements).toBeDefined();
    expect(readFileSync(configPath, 'utf8')).toBe(before);
    expect(registry.getBot('app_config').config.model).toBeUndefined();
  });

  it('still reports unrelated write failures as errors with their reason', async () => {
    const { handler } = await fresh();
    const result = await handler.handleCardAction({
      operator: { open_id: 'ou_owner' },
      action: { value: { action: 'config_set', field: 'reasoningEffort', loc: 'en' }, option: 'ultra' },
    }, deps, 'app_config');
    expect(result?.toast?.type).toBe('error');
  });
});

describe('/botconfig legacy quota', () => {
  it('keeps the read-only legacy option without rewriting it', async () => {
    const config = JSON.parse(readFileSync(configPath, 'utf8'));
    config[0].messageQuota = { defaultLimit: 5000 };
    writeFileSync(configPath, JSON.stringify(config, null, 2));
    const { registry, handler } = await fresh();

    const result = await handler.handleCardAction({
      operator: { open_id: 'ou_owner' },
      action: {
        value: { action: 'config_quota', loc: 'en' },
        option: 'legacy',
      },
    }, deps, 'app_config');

    expect(result?.toast).toMatchObject({
      type: 'info',
      content: 'Current legacy quota kept unchanged',
    });
    expect(JSON.parse(readFileSync(configPath, 'utf8'))[0].messageQuota.defaultLimit).toBe(5000);
    expect(registry.getBot('app_config').config.messageQuota?.defaultLimit).toBe(5000);
  });
});

describe('/botconfig free-input quota', () => {
  it.each([1, 12, 1000])('persists the arbitrary value %i', async quota => {
    const { registry, handler } = await fresh();
    const result = await handler.handleCardAction({
      operator: { open_id: 'ou_owner' },
      action: {
        value: { action: 'config_quota_save', loc: 'en' },
        form_value: { messageQuota: String(quota) },
      },
    }, deps, 'app_config');

    expect(result?.toast).toMatchObject({
      type: 'success',
      content: `Message quota set: ${quota} messages per person on grant cards (Oncall unmetered)`,
    });
    expect(JSON.parse(readFileSync(configPath, 'utf8'))[0].messageQuota.defaultLimit).toBe(quota);
    expect(registry.getBot('app_config').config.messageQuota?.defaultLimit).toBe(quota);
  });

  it.each(['0', '1001', '1.5', 'abc'])('rejects the invalid value %s without changing config', async raw => {
    const { registry, handler } = await fresh();
    const result = await handler.handleCardAction({
      operator: { open_id: 'ou_owner' },
      action: {
        value: { action: 'config_quota_save', loc: 'en' },
        form_value: { messageQuota: raw },
      },
    }, deps, 'app_config');

    expect(result?.toast?.type).toBe('error');
    expect(JSON.parse(readFileSync(configPath, 'utf8'))[0].messageQuota).toBeUndefined();
    expect(registry.getBot('app_config').config.messageQuota).toBeUndefined();
  });

  it('restores the built-in defaults when the input is blank', async () => {
    const config = JSON.parse(readFileSync(configPath, 'utf8'));
    config[0].messageQuota = { defaultLimit: 12 };
    writeFileSync(configPath, JSON.stringify(config, null, 2));
    const { registry, handler } = await fresh();
    const result = await handler.handleCardAction({
      operator: { open_id: 'ou_owner' },
      action: {
        value: { action: 'config_quota_save', loc: 'en' },
        form_value: { messageQuota: '  ' },
      },
    }, deps, 'app_config');

    expect(result?.toast).toMatchObject({
      type: 'success',
      content: 'Default restored: 3 messages per person on grant cards (Oncall unmetered)',
    });
    expect(JSON.parse(readFileSync(configPath, 'utf8'))[0].messageQuota).toBeUndefined();
    expect(registry.getBot('app_config').config.messageQuota).toBeUndefined();
  });
});

describe('/botconfig toggles of default-on switches', () => {
  it('the first click on an unset default-on switch turns it off, the next one back on', async () => {
    const { registry, handler } = await fresh();
    const click = () => handler.handleCardAction({
      operator: { open_id: 'ou_owner' },
      action: { value: { action: 'config_toggle', field: 'larkUserOwnerFallback', loc: 'en' } },
    }, deps, 'app_config');
    const stored = () => JSON.parse(readFileSync(configPath, 'utf-8'))[0].larkUserOwnerFallback;

    await click();
    expect(stored()).toBe(false);
    expect(registry.getBot('app_config').config.larkUserOwnerFallback).toBe(false);
    await click();
    expect(stored()).toBeUndefined();
    expect(registry.getBot('app_config').config.larkUserOwnerFallback).toBeUndefined();
  });

  it('toggles defaultWorkingDirAutoWorktreeNotify (#4961) with the same default-on semantics', async () => {
    const { registry, handler } = await fresh();
    const click = () => handler.handleCardAction({
      operator: { open_id: 'ou_owner' },
      action: { value: { action: 'config_toggle', field: 'defaultWorkingDirAutoWorktreeNotify', loc: 'zh' } },
    }, deps, 'app_config');
    const stored = () => JSON.parse(readFileSync(configPath, 'utf-8'))[0].defaultWorkingDirAutoWorktreeNotify;

    await click();
    expect(stored()).toBe(false);
    expect(registry.getBot('app_config').config.defaultWorkingDirAutoWorktreeNotify).toBe(false);
    await click();
    expect(stored()).toBeUndefined();
    expect(registry.getBot('app_config').config.defaultWorkingDirAutoWorktreeNotify).toBeUndefined();
  });

  it('the first recap click on an isolated default-off bot opts in and persists true', async () => {
    const config = JSON.parse(readFileSync(configPath, 'utf8'));
    config[0].sandbox = 'oncall';
    writeFileSync(configPath, JSON.stringify(config));
    const { registry, handler } = await fresh();
    const click = () => handler.handleCardAction({
      operator: { open_id: 'ou_owner' },
      action: { value: { action: 'config_toggle', field: 'replyCardRecap', loc: 'en' } },
    }, deps, 'app_config');
    const stored = () => JSON.parse(readFileSync(configPath, 'utf-8'))[0].replyCardRecap;

    await click();
    expect(stored()).toBe(true);
    expect(registry.getBot('app_config').config.replyCardRecap).toBe(true);
    await click();
    expect(stored()).toBe(false);
    expect(registry.getBot('app_config').config.replyCardRecap).toBe(false);
  });

  it('rejects the worktree-notify toggle for a non-admin operator', async () => {
    const { handler } = await fresh();
    const result = await handler.handleCardAction({
      operator: { open_id: 'ou_stranger' },
      action: { value: { action: 'config_toggle', field: 'defaultWorkingDirAutoWorktreeNotify', loc: 'zh' } },
    }, deps, 'app_config');
    expect(result?.toast?.type).toBe('error');
    expect(JSON.parse(readFileSync(configPath, 'utf-8'))[0]).not.toHaveProperty('defaultWorkingDirAutoWorktreeNotify');
  });
});
