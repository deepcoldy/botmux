import './helpers/require-fenced-data-dir.js';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  clearPlatformBinding,
  removePlatformBinding,
  setPrimaryPlatformBinding,
  upsertPlatformBinding,
} from '../src/platform/binding.js';
import {
  applyPlatformTeamSync,
  clearPlatformTeamSync,
  getPlatformTeamSyncRev,
  listPlatformTeams,
} from '../src/services/platform-team-store.js';
import { listTeamGroups } from '../src/services/team-groups-store.js';

const A = 'https://platform-a.example.com';
const B = 'https://staging.example.com';
const ownerA = { platformUrl: A, machineId: 'machine-a' };
const ownerB = { platformUrl: B, machineId: 'machine-b' };

let dataDir: string;
beforeEach(() => {
  clearPlatformBinding();
  dataDir = mkdtempSync(join(tmpdir(), 'botmux-platform-owner-'));
  upsertPlatformBinding({ ...ownerA, machineToken: 'token-a' });
  upsertPlatformBinding({ ...ownerB, machineToken: 'token-b' });
});
afterEach(() => {
  clearPlatformBinding();
  rmSync(dataDir, { recursive: true, force: true });
});

describe('platform team-sync owner isolation', () => {
  it('invalidates old primary trust immediately and never reuses its rev for the new primary', () => {
    applyPlatformTeamSync(dataDir, {
      rev: 'shared-rev',
      teams: [{ teamId: 'team-a', teamName: 'Team A', groupChatIds: ['oc_team_a'], bots: [], memberUnionIds: [] }],
    }, 100, ownerA);
    expect(listPlatformTeams(dataDir).map(team => team.teamId)).toEqual(['team-a']);
    expect(listTeamGroups(dataDir).some(group => group.chatId === 'oc_team_a')).toBe(true);

    setPrimaryPlatformBinding(B);
    expect(listPlatformTeams(dataDir)).toEqual([]); // even before the dashboard cleanup runs
    expect(getPlatformTeamSyncRev(dataDir, ownerB)).toBe('');
    expect(getPlatformTeamSyncRev(dataDir, ownerA)).toBe('shared-rev');

    clearPlatformTeamSync(dataDir, ownerB, 200);
    expect(listTeamGroups(dataDir).some(group => group.chatId === 'oc_team_a')).toBe(false);
    applyPlatformTeamSync(dataDir, {
      rev: 'shared-rev',
      teams: [{ teamId: 'team-b', teamName: 'Team B', groupChatIds: [], bots: [], memberUnionIds: [] }],
    }, 300, ownerB);
    expect(listPlatformTeams(dataDir).map(team => team.teamId)).toEqual(['team-b']);

    removePlatformBinding(B); // A becomes primary; B's tagged trust is rejected immediately
    expect(listPlatformTeams(dataDir)).toEqual([]);
    removePlatformBinding(A);
    expect(listPlatformTeams(dataDir)).toEqual([]);
  });

  it('an ownerless legacy snapshot cannot revive after a bind → full-unbind cycle', () => {
    clearPlatformBinding();
    applyPlatformTeamSync(dataDir, {
      rev: 'legacy-rev',
      teams: [{ teamId: 'legacy-team', teamName: 'Legacy Team', groupChatIds: [], bots: [], memberUnionIds: [] }],
    });
    upsertPlatformBinding({ ...ownerA, machineToken: 'token-a' });
    expect(listPlatformTeams(dataDir)).toEqual([]);
    removePlatformBinding(A);
    expect(listPlatformTeams(dataDir)).toEqual([]);
  });

  it('does not accept a snapshot after the same URL changes machine identity', () => {
    applyPlatformTeamSync(dataDir, {
      rev: 'rev-a',
      teams: [{ teamId: 'team-a', teamName: 'Team A', groupChatIds: [], bots: [], memberUnionIds: [] }],
    }, 100, ownerA);
    upsertPlatformBinding({ platformUrl: A, machineId: 'replacement-machine', machineToken: 'new-token' }, { makePrimary: true });
    expect(listPlatformTeams(dataDir)).toEqual([]);
    expect(getPlatformTeamSyncRev(dataDir, { platformUrl: A, machineId: 'replacement-machine' })).toBe('');
  });
});
