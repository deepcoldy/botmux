import './helpers/require-fenced-data-dir.js';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { readPlatformBotsInfo } from '../src/platform/bots-info.js';

let dataDir: string;
let botsJsonPath: string;
let previousBotsConfig: string | undefined;
let previousCoreOnly: string | undefined;

function restoreEnv(name: string, value: string | undefined): void {
  if (value === undefined) delete process.env[name];
  else process.env[name] = value;
}

function writeJson(name: string, value: unknown): void {
  writeFileSync(join(dataDir, name), JSON.stringify(value, null, 2) + '\n');
}

function cachedBot(larkAppId: string, overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    larkAppId,
    botOpenId: `ou_${larkAppId}`,
    botName: `name-${larkAppId}`,
    botAvatarUrl: `https://cdn.example.com/${larkAppId}.png`,
    cliId: 'claude-code',
    ...overrides,
  };
}

beforeEach(() => {
  dataDir = mkdtempSync(join(tmpdir(), 'botmux-platform-bots-info-'));
  botsJsonPath = join(dataDir, 'bots.json');
  previousBotsConfig = process.env.BOTS_CONFIG;
  previousCoreOnly = process.env.BOTMUX_CORE_ONLY;
  process.env.BOTS_CONFIG = botsJsonPath;
  delete process.env.BOTMUX_CORE_ONLY;
});

afterEach(() => {
  restoreEnv('BOTS_CONFIG', previousBotsConfig);
  restoreEnv('BOTMUX_CORE_ONLY', previousCoreOnly);
  rmSync(dataDir, { recursive: true, force: true });
});

describe('readPlatformBotsInfo', () => {
  it('只上报 bots.json 现存 Bot，不为尚无名片缓存的新 Bot 合成条目', () => {
    const cached = [cachedBot('cli_current'), cachedBot('cli_deleted')];
    writeJson('bots-info.json', cached);
    writeJson('bots.json', [
      { larkAppId: 'cli_current', larkAppSecret: 'secret', cliId: 'claude-code' },
      { larkAppId: 'cli_new', larkAppSecret: 'secret', cliId: 'claude-code' },
    ]);

    expect(readPlatformBotsInfo(dataDir).map(bot => bot.appId)).toEqual(['cli_current']);
    // 上报过滤不在读取路径物理删除共享名片缓存。
    expect(JSON.parse(readFileSync(join(dataDir, 'bots-info.json'), 'utf8'))).toEqual(cached);
  });

  it('把成功读取的空 bots.json 当作权威空集合', () => {
    writeJson('bots-info.json', [cachedBot('cli_deleted')]);
    writeJson('bots.json', []);

    expect(readPlatformBotsInfo(dataDir)).toEqual([]);
  });

  it('bots.json 不可读时保留缓存上报与默认能力字段', () => {
    writeJson('bots-info.json', [cachedBot('cli_current'), cachedBot('cli_deleted')]);
    process.env.BOTS_CONFIG = join(dataDir, 'missing', 'bots.json');

    const result = readPlatformBotsInfo(dataDir);
    expect(result.map(bot => bot.appId)).toEqual(['cli_current', 'cli_deleted']);
    expect(result).toMatchObject([
      { showInTeam: true, mentionable: true, transportMode: 'direct' },
      { showInTeam: true, mentionable: true, transportMode: 'direct' },
    ]);
    expect(result[0]).not.toHaveProperty('triggerUserAuthEnabled');
    expect(result[1]).not.toHaveProperty('triggerUserAuthEnabled');
  });

  it('现存 Bot 的身份、团队可见性、mentionable 与 hosted 字段保持透传', () => {
    writeJson('bots-info.json', [
      cachedBot('cli_direct'),
      cachedBot('cli_hosted', { cliId: 'codex' }),
      cachedBot('local_core', { botOpenId: null, botAvatarUrl: null, cliId: 'codex-app' }),
    ]);
    writeJson('bots.json', [
      {
        larkAppId: 'cli_direct', larkAppSecret: 'secret', cliId: 'claude-code', showInTeam: false,
        triggerUserAuth: { enabled: false },
      },
      {
        larkAppId: 'cli_hosted', cliId: 'codex', showInTeam: true,
        triggerUserAuth: {
          enabled: true, capabilities: ['lark-user', 'bytecloud'],
          credentialSource: { 'lark-user': 'local', bytecloud: 'platform' },
          bytecloudExecution: 'read-machine-write-actor',
        },
        larkTransport: {
          mode: 'hosted', platformUrl: 'https://PLATFORM.example.com:443/', hostedBotId: 'hb_current',
        },
      },
      { larkAppId: 'local_core', apiOnly: true, cliId: 'codex-app', showInTeam: false },
    ]);

    const result = readPlatformBotsInfo(dataDir);
    expect(result).toMatchObject([
      {
        appId: 'cli_direct', openId: 'ou_cli_direct', name: 'name-cli_direct',
        avatar: 'https://cdn.example.com/cli_direct.png', cli: 'claude-code',
        showInTeam: false, mentionable: true, transportMode: 'direct', specialties: [],
        triggerUserAuthEnabled: false,
      },
      {
        appId: 'cli_hosted', openId: 'ou_cli_hosted', name: 'name-cli_hosted', cli: 'codex',
        showInTeam: true, mentionable: true, transportMode: 'hosted',
        hostedBotId: 'hb_current', hostedPlatformUrl: 'https://platform.example.com', specialties: [],
        triggerUserAuthEnabled: true, triggerUserAuthMode: 'read-machine-write-actor',
        triggerUserAuthTools: ['bytedcli'],
      },
      {
        appId: 'local_core', openId: null, name: 'name-local_core', cli: 'codex-app',
        showInTeam: false, mentionable: false, transportMode: 'direct', specialties: [],
        triggerUserAuthEnabled: false,
      },
    ]);
    expect(result[0]).not.toHaveProperty('hostedBotId');
    expect(result[0]).not.toHaveProperty('hostedPlatformUrl');
    expect(result[2]).not.toHaveProperty('hostedBotId');
  });

  it('bots-info.json 损坏时沿用空清单降级', () => {
    writeFileSync(join(dataDir, 'bots-info.json'), '{invalid');
    writeJson('bots.json', [
      { larkAppId: 'cli_current', larkAppSecret: 'secret', cliId: 'claude-code' },
    ]);

    expect(readPlatformBotsInfo(dataDir)).toEqual([]);
  });
});
