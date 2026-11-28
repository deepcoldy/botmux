import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

vi.mock('@larksuiteoapi/node-sdk', () => ({ Client: class { constructor(public opts: unknown) {} } }));

import { syncAllMemberships } from '../src/dashboard/federation-spoke-api.js';
import { addMembership } from '../src/services/federation-membership-store.js';

let dir: string;
beforeEach(() => { dir = mkdtempSync(join(tmpdir(), 'botmux-spoke-excluded-')); });
afterEach(() => { delete process.env.BOTS_CONFIG; rmSync(dir, { recursive: true, force: true }); });

it('a spoke federates dispatchExcluded=true only for bots its owner excluded', async () => {
  const botsJson = join(dir, 'bots.json');
  writeFileSync(botsJson, JSON.stringify([
    { larkAppId: 'cli_out', larkAppSecret: 's', cliId: 'claude-code', dispatchExcluded: true },
    { larkAppId: 'cli_in', larkAppSecret: 's', cliId: 'claude-code' },
  ]));
  process.env.BOTS_CONFIG = botsJson;
  writeFileSync(join(dir, 'bots-info.json'), JSON.stringify([
    { larkAppId: 'cli_out', botOpenId: null, botName: 'out', cliId: 'claude-code' },
    { larkAppId: 'cli_in', botOpenId: null, botName: 'in', cliId: 'claude-code' },
  ]));
  addMembership(dir, { hubUrl: 'http://hub', teamId: 'default', teamName: 'team', syncToken: 'tok', delegationToken: 'd', deploymentId: 'dep_spoke' });
  const bodies: any[] = [];
  const fetcher = (async (_url: string, init?: RequestInit) => {
    bodies.push(JSON.parse(String(init?.body)));
    return new Response('{}', { status: 200 });
  }) as typeof fetch;
  expect(await syncAllMemberships(dir, fetcher)).toEqual({ synced: 1, failed: 0 });
  const byId = new Map(bodies[0].bots.map((bot: any) => [bot.larkAppId, bot]));
  expect((byId.get('cli_out') as any).dispatchExcluded).toBe(true);
  expect(byId.get('cli_in')).not.toHaveProperty('dispatchExcluded');
});
