import { describe, expect, it } from 'vitest';
import { readBotConfigSnapshot as readBotDefaultsConfigSnapshot } from '../src/bot-registry.js';

describe('Dashboard bot-defaults config snapshot', () => {
  it('never mixes two file generations when a cliId changes during a request', () => {
    const first = [
      { larkAppId: 'healthy', larkAppSecret: 's1', cliId: 'claude-code' },
      { larkAppId: 'changing', larkAppSecret: 's2', cliId: 'mir' },
      { larkAppId: 'tail', larkAppSecret: 's3', cliId: 'claude-code' },
    ];
    const second = [
      first[0],
      { ...first[1], cliId: 'claude-code' },
      first[2],
    ];
    let reads = 0;
    const snapshot = readBotDefaultsConfigSnapshot(() => {
      reads += 1;
      return JSON.stringify(reads === 1 ? first : second);
    });

    expect(reads).toBe(1);
    expect(snapshot.raw).toEqual(first);
    expect(snapshot.configs.map(config => config.larkAppId)).toEqual(['healthy', 'tail']);
    expect([...snapshot.botIndexByConfig.values()]).toEqual([0, 2]);
    expect([...snapshot.botIndexByConfig.keys()]).toEqual(snapshot.configs);
  });

  it('core-only returns the synthetic bot without reading an ambient registry', () => {
    const previous = {
      core: process.env.BOTMUX_CORE_ONLY,
      bot: process.env.BOTMUX_API_ONLY_BOT,
      cli: process.env.BOTMUX_CORE_CLI,
      config: process.env.BOTS_CONFIG,
    };
    process.env.BOTMUX_CORE_ONLY = '1';
    process.env.BOTMUX_API_ONLY_BOT = 'local_core';
    process.env.BOTMUX_CORE_CLI = 'claude-code';
    process.env.BOTS_CONFIG = '/ambient/ignored-bots.json';
    let reads = 0;
    try {
      const snapshot = readBotDefaultsConfigSnapshot(() => {
        reads += 1;
        throw new Error('ambient registry must not be read');
      });
      expect(reads).toBe(0);
      expect(snapshot.configs).toHaveLength(1);
      expect(snapshot.configs[0]).toMatchObject({ larkAppId: 'local_core', apiOnly: true, cliId: 'claude-code' });
      expect(snapshot.raw).toHaveLength(1);
      expect(snapshot.botIndexByConfig.get(snapshot.configs[0]!)).toBe(0);
    } finally {
      for (const [key, value] of Object.entries({
        BOTMUX_CORE_ONLY: previous.core,
        BOTMUX_API_ONLY_BOT: previous.bot,
        BOTMUX_CORE_CLI: previous.cli,
        BOTS_CONFIG: previous.config,
      })) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
    }
  });
});
