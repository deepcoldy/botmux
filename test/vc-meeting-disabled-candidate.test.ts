import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

vi.mock('@larksuiteoapi/node-sdk', () => {
  class FakeClient { constructor(public opts: Record<string, unknown>) {} }
  return { Client: FakeClient };
});

import { __vcMeetingAgentTest } from '../src/daemon.js';
import { registerBot } from '../src/bot-registry.js';

describe('VC meeting consumer candidates exclude disabled bots', () => {
  let dir: string;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'p5450-vc-'));
    process.env.BOTS_CONFIG = join(dir, 'bots.json');
    process.env.SESSION_DATA_DIR = dir;
    writeFileSync(join(dir, 'bots.json'), JSON.stringify([
      { larkAppId: 'cli_on', larkAppSecret: 's', cliId: 'claude-code', workingDir: dir },
      { larkAppId: 'cli_off', disabled: true, larkAppSecret: 's', cliId: 'claude-code', workingDir: dir },
    ]));
    // Fresh heartbeats for both apps (within the 90s freshness window).
    mkdirSync(join(dir, 'dashboard-daemons'), { recursive: true });
    for (const appId of ['cli_on', 'cli_off']) {
      writeFileSync(join(dir, 'dashboard-daemons', `${appId}.json`), JSON.stringify({
        larkAppId: appId,
        ipcPort: 19999 + (appId === 'cli_on' ? 1 : 2),
        lastHeartbeat: Date.now(),
      }));
    }
  });

  afterEach(() => {
    delete process.env.BOTS_CONFIG;
    delete process.env.SESSION_DATA_DIR;
    rmSync(dir, { recursive: true, force: true });
  });

  it('does not select a disabled app even with a fresh online heartbeat', () => {
    const candidates = __vcMeetingAgentTest.vcMeetingConsumerCandidates({} as any);
    const ids = candidates.map(c => c.larkAppId);
    expect(ids).toContain('cli_on');
    expect(ids).not.toContain('cli_off');
  });

  it('excludes a disabled app explicitly listed in agentCandidates', () => {
    const candidates = __vcMeetingAgentTest.vcMeetingConsumerCandidates({
      meetingConsumer: { agentCandidates: [{ larkAppId: 'cli_off' }] },
    } as any);
    expect(candidates.map(c => c.larkAppId)).not.toContain('cli_off');
  });

  it('allows an explicitly listed duplicate App that has an enabled row alongside a disabled one', () => {
    writeFileSync(join(dir, 'bots.json'), JSON.stringify([
      { larkAppId: 'cli_dup', larkAppSecret: 's', cliId: 'claude-code', workingDir: dir },
      { larkAppId: 'cli_dup', disabled: true, larkAppSecret: 's', cliId: 'claude-code', workingDir: dir },
    ]));
    writeFileSync(join(dir, 'dashboard-daemons', 'cli_dup.json'), JSON.stringify({
      larkAppId: 'cli_dup',
      ipcPort: 19997,
      lastHeartbeat: Date.now(),
    }));
    const candidates = __vcMeetingAgentTest.vcMeetingConsumerCandidates({
      meetingConsumer: { agentCandidates: [{ larkAppId: 'cli_dup' }] },
    } as any);
    expect(candidates.map(c => c.larkAppId)).toContain('cli_dup');
  });

  it('rejects an explicitly listed App whose every row is disabled', () => {
    writeFileSync(join(dir, 'bots.json'), JSON.stringify([
      { larkAppId: 'cli_only_off', disabled: true, larkAppSecret: 's', cliId: 'claude-code' },
    ]));
    writeFileSync(join(dir, 'dashboard-daemons', 'cli_only_off.json'), JSON.stringify({
      larkAppId: 'cli_only_off',
      ipcPort: 19996,
      lastHeartbeat: Date.now(),
    }));
    const candidates = __vcMeetingAgentTest.vcMeetingConsumerCandidates({
      meetingConsumer: { agentCandidates: [{ larkAppId: 'cli_only_off' }] },
    } as any);
    expect(candidates.map(c => c.larkAppId)).not.toContain('cli_only_off');
  });

  it('fails closed for explicit candidates when bots.json is malformed', () => {
    writeFileSync(process.env.BOTS_CONFIG!, '{ not json', 'utf-8');
    const candidates = __vcMeetingAgentTest.vcMeetingConsumerCandidates({
      meetingConsumer: { agentCandidates: [{ larkAppId: 'cli_on' }] },
    } as any);
    expect(candidates).toEqual([]);
  });

  it('rejects explicit candidates when a pinned BOTS_CONFIG disappears (raw ENOENT is not absent)', () => {
    // An explicit pinned path that is now missing is an authority fault, unlike
    // the absent DEFAULT config (BotConfigNotFoundError) used by registry-driven tests.
    process.env.BOTS_CONFIG = join(dir, 'pinned-missing.json');
    const candidates = __vcMeetingAgentTest.vcMeetingConsumerCandidates({
      meetingConsumer: { agentCandidates: [{ larkAppId: 'cli_on' }] },
    } as any);
    expect(candidates).toEqual([]);
  });

  it('excludes a stale in-memory registered bot after its row is disabled (default chain)', () => {
    // Registered while enabled in this process, then the on-disk row flips disabled.
    registerBot({ larkAppId: 'cli_stale_r6', larkAppSecret: 's', cliId: 'claude-code', workingDir: dir } as any);
    writeFileSync(join(dir, 'bots.json'), JSON.stringify([
      { larkAppId: 'cli_stale_r6', disabled: true, larkAppSecret: 's', cliId: 'claude-code', workingDir: dir },
    ]));
    writeFileSync(join(dir, 'dashboard-daemons', 'cli_stale_r6.json'), JSON.stringify({
      larkAppId: 'cli_stale_r6', ipcPort: 19995, lastHeartbeat: Date.now(),
    }));
    const candidates = __vcMeetingAgentTest.vcMeetingConsumerCandidates({} as any);
    expect(candidates.map(c => c.larkAppId)).not.toContain('cli_stale_r6');
  });
});
