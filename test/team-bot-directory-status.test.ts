/**
 * Regression for the P2 roster-completeness finding on PR #4793: a failed
 * federation hub must be surfaced to write paths so a same-named remote bot is
 * not silently resolved to the local app from a partial directory.
 */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  fetchTeamBotDirectory,
  fetchTeamBotDirectoryWithStatus,
  fetchRemoteHubBotDirectoryWithStatus,
  type Fetcher,
} from '../src/services/team-bot-directory.js';

const roots: string[] = [];

function makeDataDir(memberships: Record<string, unknown>): string {
  const root = mkdtempSync(join(tmpdir(), 'team-dir-status-'));
  roots.push(root);
  const dataDir = join(root, '.botmux', 'data');
  mkdirSync(dataDir, { recursive: true });
  writeFileSync(join(dataDir, 'federation-memberships.json'), JSON.stringify(memberships));
  return dataDir;
}

afterEach(() => {
  for (const r of roots.splice(0)) rmSync(r, { recursive: true, force: true });
});

describe('fetchTeamBotDirectoryWithStatus', () => {
  it('records failed hubs while keeping successful roster entries', async () => {
    const dataDir = makeDataDir({
      'http://hub-good.example::t1': {
        hubUrl: 'http://hub-good.example', teamId: 't1', teamName: 'Good',
        syncToken: 'tok-good', deploymentId: 'd1', joinedAt: 1,
      },
      'http://hub-bad.example::t2': {
        hubUrl: 'http://hub-bad.example', teamId: 't2', teamName: 'Bad',
        syncToken: 'tok-bad', deploymentId: 'd2', joinedAt: 1,
      },
    });
    const fetcher: Fetcher = async (url) => {
      if (url.includes('hub-bad')) {
        return { ok: false, status: 503, json: async () => ({ error: 'upstream down' }) };
      }
      return {
        ok: true, status: 200,
        json: async () => ({ ok: true, bots: [{ name: 'RemoteNova', larkAppId: 'cli_remote_nova', deployment: { name: 'dep-a' } }] }),
      };
    };

    const status = await fetchTeamBotDirectoryWithStatus(dataDir, { fetcher });
    expect(status.remoteFailures).toEqual(['http://hub-bad.example']);
    expect(status.entries.map(e => e.larkAppId)).toContain('cli_remote_nova');
    const remote = await fetchRemoteHubBotDirectoryWithStatus(dataDir, { fetcher });
    expect(remote.failedHubs).toEqual(['http://hub-bad.example']);
    expect(remote.entries.map(e => e.larkAppId)).toEqual(['cli_remote_nova']);

    // The legacy entries-only wrapper keeps its shape for read/display callers.
    const entries = await fetchTeamBotDirectory(dataDir, { fetcher });
    expect(Array.isArray(entries)).toBe(true);
    expect(entries.map(e => e.larkAppId)).toContain('cli_remote_nova');
  });

  it('records a hub whose fetch throws (network error) as failed', async () => {
    const dataDir = makeDataDir({
      'http://hub-throw.example::t9': {
        hubUrl: 'http://hub-throw.example', teamId: 't9', teamName: 'Throw',
        syncToken: 'tok', deploymentId: 'd9', joinedAt: 1,
      },
    });
    const fetcher: Fetcher = async () => { throw new Error('ECONNREFUSED'); };
    const status = await fetchTeamBotDirectoryWithStatus(dataDir, { fetcher });
    expect(status.remoteFailures).toEqual(['http://hub-throw.example']);
    expect(status.entries).toEqual([]);
  });

  it('reports no failures when there are no membership sources (local-only behavior)', async () => {
    const dataDir = makeDataDir({});
    const status = await fetchTeamBotDirectoryWithStatus(dataDir);
    expect(status.remoteFailures).toEqual([]);
    expect(status.entries).toEqual([]);
  });

  it('treats a 200 roster with malformed bot rows (missing appId) as a failed source', async () => {
    const dataDir = makeDataDir({
      'http://hub-malformed.example::t1': {
        hubUrl: 'http://hub-malformed.example', teamId: 't1', teamName: 'Malformed',
        syncToken: 'tok', deploymentId: 'd1', joinedAt: 1,
      },
    });
    const fetcher: Fetcher = async () => ({
      ok: true, status: 200,
      // One row lacks larkAppId (silently dropped by the old parser while the
      // source was still reported healthy), one valid row.
      json: async () => ({ ok: true, bots: [
        { name: 'GhostNova' },
        { name: 'RealBot', larkAppId: 'cli_real_bot' },
      ] }),
    });
    const status = await fetchTeamBotDirectoryWithStatus(dataDir, { fetcher });
    expect(status.remoteFailures).toEqual(['http://hub-malformed.example']);
    // The well-formed row is still returned for exact-appId use.
    expect(status.entries.map(e => e.larkAppId)).toEqual(['cli_real_bot']);
  });

  it('reports no failures when every hub roster is complete', async () => {
    const dataDir = makeDataDir({
      'http://hub-ok.example::t1': {
        hubUrl: 'http://hub-ok.example', teamId: 't1', teamName: 'Ok',
        syncToken: 'tok', deploymentId: 'd1', joinedAt: 1,
      },
    });
    const fetcher: Fetcher = async () => ({
      ok: true, status: 200,
      json: async () => ({ ok: true, bots: [{ name: 'Nova', larkAppId: 'cli_nova' }] }),
    });
    const status = await fetchTeamBotDirectoryWithStatus(dataDir, { fetcher });
    expect(status.remoteFailures).toEqual([]);
    expect(status.entries.map(e => e.larkAppId)).toEqual(['cli_nova']);
  });
});
