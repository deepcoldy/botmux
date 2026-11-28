import { describe, it, expect } from 'vitest';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { assertDispatchTargetsAllowed, dispatchExcludedApps, excludedLocalBotOpenIds } from '../src/services/dispatch-exclusion.js';
import { FEDERATION_STALE_MS } from '../src/services/federation-roster.js';
import { formatChatBotsForCli } from '../src/cli/bots-list-output.js';

const none = { localConfigs: () => [], federated: () => [] };

describe('dispatch exclusion (不参与调度)', () => {
  it('collects excluded bots from local config, stored federation deployments and hub rosters', () => {
    const excluded = dispatchExcludedApps('/unused', [{ bots: [{ appId: 'cli_hub', dispatchExcluded: true }, { appId: 'cli_hub_ok' }] }], {
      localConfigs: () => [{ larkAppId: 'cli_local', dispatchExcluded: true }, { larkAppId: 'cli_local_ok' }],
      federated: () => [{ deployment: { bots: [{ larkAppId: 'cli_fed', dispatchExcluded: true }, { larkAppId: 'cli_fed_ok' }] } }],
    });
    expect([...excluded].sort()).toEqual(['cli_fed', 'cli_hub', 'cli_local']);
  });

  it('refuses only the excluded targets and names them', () => {
    const sources = { ...none, localConfigs: () => [{ larkAppId: 'cli_out', dispatchExcluded: true }] };
    expect(() => assertDispatchTargetsAllowed('/unused', ['cli_ok'], [], sources)).not.toThrow();
    expect(() => assertDispatchTargetsAllowed('/unused', ['cli_ok', 'cli_out'], [], sources)).toThrow(/executor_dispatch_excluded.*cli_out/);
  });

  it('an unreadable source counts as participating instead of blocking every dispatch', () => {
    const broken = { localConfigs: () => { throw new Error('no bots.json'); }, federated: () => { throw new Error('corrupt'); } };
    expect(() => assertDispatchTargetsAllowed('/unused', ['cli_any'], [], broken)).not.toThrow();
  });

  it('bots list marks an excluded bot on its dispatch hints only', () => {
    const member = (larkAppId: string) => ({ larkAppId, openId: `ou_${larkAppId}`, name: larkAppId, cliId: 'claude-code',
      source: 'configured', capability: null, hasTeamRole: false, mentionable: true, mentionSource: 'cross-ref' }) as any;
    const facts = { workspaceSource: 'unknown', mentionMode: 'always', replyMode: 'chat-topic', transport: true } as const;
    const rows = formatChatBotsForCli([member('cli_out'), member('cli_in')], 'cli_self', {
      cli_out: { ...facts, dispatchExcluded: true }, cli_in: { ...facts },
    });
    expect(rows.find(r => r.larkAppId === 'cli_out')!.dispatch.excluded).toBe(true);
    expect(rows.find(r => r.larkAppId === 'cli_in')!.dispatch).not.toHaveProperty('excluded');
  });

  it('ignores an exclusion advertised by a deployment that stopped syncing', () => {
    const now = 1_800_000_000_000;
    const federated = () => [
      { deployment: { lastSeenAt: now - FEDERATION_STALE_MS - 1, bots: [{ larkAppId: 'cli_stale', dispatchExcluded: true }] } },
      { deployment: { lastSeenAt: now, bots: [{ larkAppId: 'cli_live', dispatchExcluded: true }] } },
    ];
    expect([...dispatchExcludedApps('/unused', [], { localConfigs: () => [], federated, now })]).toEqual(['cli_live']);
  });

  it('maps excluded local bots to the open_ids a dispatcher would pass with --bot', () => {
    const dir = mkdtempSync(join(tmpdir(), 'botmux-excluded-openids-'));
    try {
      writeFileSync(join(dir, 'bots-info.json'), JSON.stringify([
        { larkAppId: 'cli_out', botOpenId: 'ou_out_self', botName: 'out', cliId: 'claude-code' },
        { larkAppId: 'cli_in', botOpenId: 'ou_in_self', botName: 'in', cliId: 'claude-code' },
      ]));
      writeFileSync(join(dir, 'bot-openids-cli_viewer.json'), JSON.stringify({ out: 'ou_out_seen_by_viewer', in: 'ou_in_seen_by_viewer' }));
      const map = excludedLocalBotOpenIds(dir, 'cli_viewer', [{ larkAppId: 'cli_out', dispatchExcluded: true }, { larkAppId: 'cli_in' }]);
      expect(map.get('ou_out_seen_by_viewer')).toBe('cli_out');
      expect(map.get('ou_out_self')).toBe('cli_out');
      expect(map.has('ou_in_seen_by_viewer')).toBe(false);
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });
});
