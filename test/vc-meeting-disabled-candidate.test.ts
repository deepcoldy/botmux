import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

vi.mock('@larksuiteoapi/node-sdk', () => {
  class FakeClient { constructor(public opts: Record<string, unknown>) {} }
  return { Client: FakeClient };
});

import { __vcMeetingAgentTest } from '../src/daemon.js';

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
});
