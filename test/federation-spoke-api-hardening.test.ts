/**
 * Security and reliability hardening tests for federation spoke API:
 * - Outbound hub URL validation (input + persisted membership revalidation)
 * - redirect: 'error' enforcement across all 8 outbound hub calls
 * - hubIdentityConflict isolation across sync, group, roster, board, and leave
 * - groupChatIds sanitization, deduplication, and write cap
 * - join-remote response validation, conflict handling, and post-join resilience
 * - Safe URI decoding on dynamic route parameters
 * - remote-board / remote-board-move timeout HTTP status mapping
 */
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
  handleFederationSpokeApi,
  syncAllMemberships,
} from '../src/dashboard/federation-spoke-api.js';
import { getDeploymentIdentity } from '../src/services/deployment-identity.js';
import { addMembership, listMemberships } from '../src/services/federation-membership-store.js';
import { listTeamGroups } from '../src/services/team-groups-store.js';

let dataDir = '';

beforeEach(() => {
  dataDir = mkdtempSync(join(tmpdir(), 'botmux-spoke-hardening-'));
  writeFileSync(join(dataDir, 'bots-info.json'), JSON.stringify([
    { larkAppId: 'cli_local', botOpenId: null, botName: 'LocalBot', cliId: 'claude' },
  ]));
});

afterEach(() => {
  rmSync(dataDir, { recursive: true, force: true });
});

function makeUrl(path: string): URL {
  return new URL(`http://dashboard.local${path}`);
}

function makeReq(method: string, path: string, body?: unknown): any {
  const req: any = { method, url: path, headers: {} };
  req[Symbol.asyncIterator] = async function* () {
    if (body !== undefined) yield Buffer.from(JSON.stringify(body));
  };
  return req;
}

function makeRes(): any {
  const res: any = { statusCode: 0, _headers: {} as Record<string, any>, _body: '' };
  res.setHeader = (k: string, v: any) => { res._headers[k.toLowerCase()] = v; };
  res.writeHead = (s: number, h?: any) => { res.statusCode = s; if (h) Object.assign(res._headers, h); };
  res.end = (b?: string) => { res._body = b ?? ''; };
  return res;
}

function parseJson(res: any): any {
  return JSON.parse(res._body);
}

function jsonResp(status: number, body: unknown): Response {
  return {
    ok: status >= 200 && status < 300,
    status,
    json: async () => body,
  } as unknown as Response;
}

function writeRawMemberships(record: Record<string, unknown>): void {
  writeFileSync(join(dataDir, 'federation-memberships.json'), JSON.stringify(record, null, 2));
}

describe('federation spoke API security hardening', () => {
  describe('outbound hub URL boundaries', () => {
    it.each([
      ['hash fragment truncation', 'http://internal-svc:8080/admin/reset#'],
      ['hash with fragment', 'http://internal-svc:8080/admin#frag'],
      ['query string', 'http://internal-svc:8080/hook?a=1'],
      ['bare trailing query', 'http://internal-svc:8080/hook?'],
      ['embedded user:pass credentials', 'http://user:pass@hub.test:7891'],
      ['embedded empty credentials', 'http://@hub.test:7891'],
      ['dot-dot path traversal', 'http://hub.test:7891/a/../b'],
      ['encoded dot traversal', 'http://hub.test:7891/%2e%2e/admin'],
      ['encoded slash', 'http://hub.test:7891/%2fadmin'],
      ['encoded backslash', 'http://hub.test:7891/%5cadmin'],
      ['raw backslash', 'http://hub.test:7891\\admin'],
      ['composite key delimiter ::', 'http://hub.test:7891/a::b'],
      ['CRLF control characters', 'http://hub.test:7891/a\r\nX-Injected: 1'],
      ['embedded whitespace', 'http://hub.test:7891/path with space'],
      ['non-http ftp scheme', 'ftp://hub.test:7891'],
      ['javascript scheme', 'javascript:alert(1)'],
      ['file scheme', 'file:///etc/passwd'],
    ])('join-remote rejects %s (%s) with 400 bad_hub_url and 0 outbound calls', async (_label, badUrl) => {
      const fetcher = vi.fn(async () => jsonResp(200, { ok: true, teamId: 't', teamName: 'T', syncToken: 'tok' }));
      const res = makeRes();
      await handleFederationSpokeApi(
        makeReq('POST', '/api/team/join-remote', { hubUrl: badUrl, inviteCode: 'INV' }),
        res,
        makeUrl('/api/team/join-remote'),
        { dataDir, fetcher: fetcher as any },
      );
      expect(res.statusCode).toBe(400);
      expect(parseJson(res)).toEqual({ ok: false, error: 'bad_hub_url' });
      expect(fetcher).not.toHaveBeenCalled();
      expect(listMemberships(dataDir)).toEqual([]);
    });

    it.each([
      ['localhost with trailing slash', 'http://127.0.0.1:3000/', 'http://127.0.0.1:3000'],
      ['https reverse-proxy subpath', 'https://hub.example/prefix/', 'https://hub.example/prefix'],
      ['lan hostname without slash', 'http://hub.internal:7891', 'http://hub.internal:7891'],
    ])('join-remote accepts and normalizes valid hub URL: %s', async (_label, input, expectedBase) => {
      const seenUrls: string[] = [];
      const fetcher = vi.fn(async (u: any) => {
        seenUrls.push(String(u));
        return jsonResp(200, { ok: true, teamId: 'team_1', teamName: 'Team 1', syncToken: 'STOK_1' });
      });
      const res = makeRes();
      await handleFederationSpokeApi(
        makeReq('POST', '/api/team/join-remote', { hubUrl: input, inviteCode: 'INV' }),
        res,
        makeUrl('/api/team/join-remote'),
        { dataDir, fetcher: fetcher as any, refreshHubRosters: async () => [] },
      );
      expect(res.statusCode).toBe(200);
      expect(seenUrls).toEqual([`${expectedBase}/api/federation/join`]);
      expect(parseJson(res)).toEqual({ ok: true, hubUrl: expectedBase, teamId: 'team_1', teamName: 'Team 1' });
      expect(listMemberships(dataDir)[0].hubUrl).toBe(expectedBase);
    });

    it('revalidates tampered persisted hubUrl before sending Bearer syncToken on all read/write/sync routes', async () => {
      const tamperedUrl = 'http://internal-svc:8080/admin#';
      const selfId = getDeploymentIdentity(dataDir).deploymentId;
      writeRawMemberships({
        [`${tamperedUrl}::default`]: {
          hubUrl: tamperedUrl,
          teamId: 'default',
          teamName: 'Tampered',
          syncToken: 'SECRET_TOKEN',
          deploymentId: selfId,
          joinedAt: Date.now(),
        },
      });
      const fetcher = vi.fn(async () => jsonResp(200, { ok: true }));

      // syncAllMemberships skips without sending token
      const syncOut = await syncAllMemberships(dataDir, fetcher as any);
      expect(syncOut).toEqual({ synced: 0, failed: 1 });
      expect(fetcher).not.toHaveBeenCalled();

      // remote-roster reports bad_hub_url without calling fetcher
      const rosterRes = makeRes();
      await handleFederationSpokeApi(
        makeReq('GET', '/api/team/remote-roster'),
        rosterRes,
        makeUrl('/api/team/remote-roster'),
        { dataDir, fetcher: fetcher as any },
      );
      expect(rosterRes.statusCode).toBe(200);
      expect(parseJson(rosterRes).memberships).toEqual([
        { hubUrl: tamperedUrl, teamId: 'default', teamName: 'Tampered', ok: false, roster: null, error: 'bad_hub_url' },
      ]);
      expect(fetcher).not.toHaveBeenCalled();

      // remote-board blocks with 400 bad_hub_url
      const boardKey = `${tamperedUrl}::default`;
      const boardRes = makeRes();
      await handleFederationSpokeApi(
        makeReq('GET', `/api/team/remote-board?key=${encodeURIComponent(boardKey)}`),
        boardRes,
        makeUrl(`/api/team/remote-board?key=${encodeURIComponent(boardKey)}`),
        { dataDir, fetcher: fetcher as any },
      );
      expect(boardRes.statusCode).toBe(400);
      expect(parseJson(boardRes)).toEqual({ ok: false, error: 'bad_hub_url' });
      expect(fetcher).not.toHaveBeenCalled();

      // remote-board-move blocks with 400 bad_hub_url
      const moveRes = makeRes();
      await handleFederationSpokeApi(
        makeReq('POST', '/api/team/remote-board-move', { key: boardKey, sessionId: 's1', column: 'done', position: 0 }),
        moveRes,
        makeUrl('/api/team/remote-board-move'),
        { dataDir, fetcher: fetcher as any },
      );
      expect(moveRes.statusCode).toBe(400);
      expect(parseJson(moveRes)).toEqual({ ok: false, error: 'bad_hub_url' });
      expect(fetcher).not.toHaveBeenCalled();
    });
  });

  describe('redirect: error enforcement across all 8 outbound hub calls', () => {
    it('passes redirect: error on every outbound hub request', async () => {
      const observed: Array<{ url: string; redirect: RequestRedirect | undefined }> = [];
      const fetcher = vi.fn(async (u: any, init?: RequestInit) => {
        const urlStr = String(u);
        observed.push({ url: urlStr, redirect: init?.redirect });
        if (urlStr.endsWith('/api/federation/join')) {
          return jsonResp(200, { ok: true, teamId: 'team_red', teamName: 'Red', syncToken: 'TOK_RED' });
        }
        if (urlStr.endsWith('/api/federation/sync')) {
          return jsonResp(200, { ok: true, groupChatIds: ['oc_chat1'] });
        }
        if (urlStr.endsWith('/api/federation/roster')) {
          return jsonResp(200, { ok: true, deployments: [], bots: [], team: { id: 'team_red', name: 'Red' } });
        }
        return jsonResp(200, { ok: true });
      });

      // 1. join-remote (/api/federation/join)
      let res = makeRes();
      await handleFederationSpokeApi(
        makeReq('POST', '/api/team/join-remote', { hubUrl: 'https://hub.example/sub', inviteCode: 'INV' }),
        res,
        makeUrl('/api/team/join-remote'),
        { dataDir, fetcher: fetcher as any, refreshHubRosters: async () => [] },
      );
      expect(res.statusCode).toBe(200);

      // 2 & 3. syncAllMemberships (/api/federation/sync + /api/federation/team-sessions)
      const syncRes = await syncAllMemberships(dataDir, fetcher as any, undefined, () => [
        { sessionId: 'sess_1', chatId: 'oc_chat1', status: 'active', lastMessageAt: 100 },
      ]);
      expect(syncRes).toEqual({ synced: 1, failed: 0 });

      // 4. remote-group (/api/federation/group)
      res = makeRes();
      await handleFederationSpokeApi(
        makeReq('POST', '/api/team/remote-group', {
          hubUrl: 'https://hub.example/sub', teamId: 'team_red', name: 'g', larkAppIds: ['cli_local'],
        }),
        res,
        makeUrl('/api/team/remote-group'),
        { dataDir, fetcher: fetcher as any },
      );
      expect(res.statusCode).toBe(200);

      // 5. remote-roster (/api/federation/roster)
      res = makeRes();
      await handleFederationSpokeApi(
        makeReq('GET', '/api/team/remote-roster'),
        res,
        makeUrl('/api/team/remote-roster'),
        { dataDir, fetcher: fetcher as any },
      );
      expect(res.statusCode).toBe(200);

      // 6. remote-board (/api/federation/team-board)
      const boardKey = 'https://hub.example/sub::team_red';
      res = makeRes();
      await handleFederationSpokeApi(
        makeReq('GET', `/api/team/remote-board?key=${encodeURIComponent(boardKey)}`),
        res,
        makeUrl(`/api/team/remote-board?key=${encodeURIComponent(boardKey)}`),
        { dataDir, fetcher: fetcher as any },
      );
      expect(res.statusCode).toBe(200);

      // 7. remote-board-move (/api/federation/team-board-move)
      res = makeRes();
      await handleFederationSpokeApi(
        makeReq('POST', '/api/team/remote-board-move', { key: boardKey, sessionId: 'sess_1', column: 'todo', position: 0 }),
        res,
        makeUrl('/api/team/remote-board-move'),
        { dataDir, fetcher: fetcher as any },
      );
      expect(res.statusCode).toBe(200);

      // 8. leave-remote (/api/federation/leave)
      res = makeRes();
      await handleFederationSpokeApi(
        makeReq('POST', '/api/team/leave-remote', { hubUrl: 'https://hub.example/sub', teamId: 'team_red' }),
        res,
        makeUrl('/api/team/leave-remote'),
        { dataDir, fetcher: fetcher as any },
      );
      expect(res.statusCode).toBe(200);

      const expectedEndpoints = [
        'https://hub.example/sub/api/federation/join',
        'https://hub.example/sub/api/federation/sync',
        'https://hub.example/sub/api/federation/team-sessions',
        'https://hub.example/sub/api/federation/group',
        'https://hub.example/sub/api/federation/roster',
        'https://hub.example/sub/api/federation/team-board',
        'https://hub.example/sub/api/federation/team-board-move',
        'https://hub.example/sub/api/federation/leave',
      ];
      for (const ep of expectedEndpoints) {
        const hits = observed.filter(o => o.url === ep);
        expect(hits.length).toBeGreaterThanOrEqual(1);
        for (const hit of hits) expect(hit.redirect).toBe('error');
      }
    });
  });

  describe('hubIdentityConflict isolation across all outbound paths', () => {
    it('blocks sync, group, roster, board, board-move, and skips remote revoke on leave for conflicted hubs', async () => {
      const selfId = getDeploymentIdentity(dataDir).deploymentId;
      addMembership(dataDir, {
        hubUrl: 'http://hijacked.test:7891',
        teamId: 'team_bad',
        teamName: 'Hijacked',
        syncToken: 'LEAK_GUARD_TOKEN',
        deploymentId: selfId,
        hubDeploymentId: 'dep_orig_hub',
        hubIdentityConflict: true,
      });
      addMembership(dataDir, {
        hubUrl: 'http://healthy.test:7891',
        teamId: 'team_ok',
        teamName: 'Healthy',
        syncToken: 'HEALTHY_TOKEN',
        deploymentId: selfId,
        hubDeploymentId: 'dep_ok_hub',
      });

      const calledUrls: string[] = [];
      const fetcher = vi.fn(async (u: any) => {
        const s = String(u);
        calledUrls.push(s);
        if (s.includes('hijacked.test')) {
          throw new Error('must never call hijacked hub');
        }
        if (s.endsWith('/api/federation/sync')) {
          return jsonResp(200, { ok: true, groupChatIds: ['oc_ok_chat'] });
        }
        if (s.endsWith('/api/federation/roster')) {
          return jsonResp(200, { ok: true, deployments: [], bots: [], team: { id: 'team_ok', name: 'Healthy' } });
        }
        return jsonResp(200, { ok: true });
      });

      // syncAllMemberships: skips hijacked hub, syncs healthy sibling
      const syncOut = await syncAllMemberships(dataDir, fetcher as any, undefined, () => [
        { sessionId: 's_ok', chatId: 'oc_ok_chat', status: 'active', lastMessageAt: 10 },
      ]);
      expect(syncOut).toEqual({ synced: 1, failed: 1 });
      expect(calledUrls.some(u => u.includes('hijacked.test'))).toBe(false);
      expect(listTeamGroups(dataDir, 'team_bad')).toEqual([]);
      expect(listTeamGroups(dataDir, 'team_ok').map(g => g.chatId)).toEqual(['oc_ok_chat']);

      // remote-group: 409 hub_identity_conflict, 0 calls (including no pre-sync)
      fetcher.mockClear();
      let res = makeRes();
      await handleFederationSpokeApi(
        makeReq('POST', '/api/team/remote-group', {
          hubUrl: 'http://hijacked.test:7891', teamId: 'team_bad', name: 'g', larkAppIds: ['cli_local'],
        }),
        res,
        makeUrl('/api/team/remote-group'),
        { dataDir, fetcher: fetcher as any },
      );
      expect(res.statusCode).toBe(409);
      expect(parseJson(res)).toEqual({ ok: false, error: 'hub_identity_conflict' });
      expect(fetcher).not.toHaveBeenCalled();

      // remote-board: 409 hub_identity_conflict, 0 calls
      const badKey = 'http://hijacked.test:7891::team_bad';
      res = makeRes();
      await handleFederationSpokeApi(
        makeReq('GET', `/api/team/remote-board?key=${encodeURIComponent(badKey)}`),
        res,
        makeUrl(`/api/team/remote-board?key=${encodeURIComponent(badKey)}`),
        { dataDir, fetcher: fetcher as any },
      );
      expect(res.statusCode).toBe(409);
      expect(parseJson(res)).toEqual({ ok: false, error: 'hub_identity_conflict' });
      expect(fetcher).not.toHaveBeenCalled();

      // remote-board-move: 409 hub_identity_conflict, 0 calls
      res = makeRes();
      await handleFederationSpokeApi(
        makeReq('POST', '/api/team/remote-board-move', { key: badKey, sessionId: 's1', column: 'done', position: 0 }),
        res,
        makeUrl('/api/team/remote-board-move'),
        { dataDir, fetcher: fetcher as any },
      );
      expect(res.statusCode).toBe(409);
      expect(parseJson(res)).toEqual({ ok: false, error: 'hub_identity_conflict' });
      expect(fetcher).not.toHaveBeenCalled();

      // remote-roster: returns error entry for hijacked hub without calling it; healthy hub succeeds
      res = makeRes();
      await handleFederationSpokeApi(
        makeReq('GET', '/api/team/remote-roster'),
        res,
        makeUrl('/api/team/remote-roster'),
        { dataDir, fetcher: fetcher as any },
      );
      expect(res.statusCode).toBe(200);
      const rosterMembers = parseJson(res).memberships;
      expect(rosterMembers.find((m: any) => m.teamId === 'team_bad')).toEqual({
        hubUrl: 'http://hijacked.test:7891',
        teamId: 'team_bad',
        teamName: 'Hijacked',
        ok: false,
        roster: null,
        error: 'hub_identity_conflict',
      });
      expect(rosterMembers.find((m: any) => m.teamId === 'team_ok')?.ok).toBe(true);
      expect(calledUrls.some(u => u.includes('hijacked.test'))).toBe(false);

      // leave-remote: skips remote /leave call (no token leak) but removes membership locally
      fetcher.mockClear();
      res = makeRes();
      await handleFederationSpokeApi(
        makeReq('POST', '/api/team/leave-remote', { hubUrl: 'http://hijacked.test:7891', teamId: 'team_bad' }),
        res,
        makeUrl('/api/team/leave-remote'),
        { dataDir, fetcher: fetcher as any },
      );
      expect(res.statusCode).toBe(200);
      expect(parseJson(res)).toEqual({ ok: true, hubRevoked: false });
      expect(fetcher).not.toHaveBeenCalled();
      expect(listMemberships(dataDir).map(m => m.teamId)).toEqual(['team_ok']);
    });
  });

  describe('syncAllMemberships groupChatIds sanitization and cap', () => {
    it('filters invalid types/characters, deduplicates, and caps persisted groupChatIds at 500', async () => {
      const selfId = getDeploymentIdentity(dataDir).deploymentId;
      addMembership(dataDir, {
        hubUrl: 'http://hub.test:7891',
        teamId: 'default',
        teamName: 'Team',
        syncToken: 'STOK',
        deploymentId: selfId,
      });

      const validMany = Array.from({ length: 650 }, (_, i) => `oc_group_${i}`);
      const payloadIds: unknown[] = [
        null,
        undefined,
        12345,
        { malicious: true },
        ['nested'],
        '',
        '   ',
        'oc_bad space',
        'oc_bad\nline',
        'oc_bad/slash',
        'a'.repeat(129),
        'oc_group_0',
        'oc_group_0',
        ...validMany,
      ];

      let reportedSessionChatIds: string[] = [];
      const fetcher = vi.fn(async (u: any, init?: RequestInit) => {
        const s = String(u);
        if (s.endsWith('/api/federation/sync')) {
          return jsonResp(200, { ok: true, groupChatIds: payloadIds });
        }
        if (s.endsWith('/api/federation/team-sessions')) {
          const parsed = JSON.parse(String(init?.body ?? '{}'));
          reportedSessionChatIds = (parsed.sessions ?? []).map((x: any) => x.chatId);
          return jsonResp(200, { ok: true });
        }
        return jsonResp(200, { ok: true });
      });

      const out = await syncAllMemberships(dataDir, fetcher as any, undefined, () => [
        { sessionId: 's_valid', chatId: 'oc_group_0', status: 'active', lastMessageAt: 2 },
        { sessionId: 's_null', chatId: 'null', status: 'active', lastMessageAt: 1 },
        { sessionId: 's_over_cap', chatId: 'oc_group_600', status: 'active', lastMessageAt: 1 },
      ]);

      expect(out).toEqual({ synced: 1, failed: 0 });
      const persisted = listTeamGroups(dataDir, 'default').map(g => g.chatId);
      expect(persisted.length).toBe(500);
      expect(new Set(persisted).size).toBe(500);
      expect(persisted[0]).toBe('oc_group_0');
      expect(persisted[499]).toBe('oc_group_499');
      expect(persisted).not.toContain('null');
      expect(persisted).not.toContain('[object Object]');
      expect(persisted).not.toContain('oc_bad space');
      expect(persisted).not.toContain('oc_group_500');
      expect(reportedSessionChatIds).toEqual(['oc_group_0']);
    });
  });

  describe('join-remote response validation, conflict handling, and post-join resilience', () => {
    it.each([
      ['missing teamId and syncToken', { ok: true }],
      ['non-boolean ok', { ok: 'yes', teamId: 't1', teamName: 'T', syncToken: 'tok' }],
      ['teamId containing ::', { ok: true, teamId: 'a::b', teamName: 'T', syncToken: 'tok' }],
      ['teamId with control char', { ok: true, teamId: 't1\n', teamName: 'T', syncToken: 'tok' }],
      ['oversized teamId', { ok: true, teamId: 't'.repeat(129), teamName: 'T', syncToken: 'tok' }],
      ['empty syncToken', { ok: true, teamId: 't1', teamName: 'T', syncToken: '' }],
      ['syncToken with CRLF', { ok: true, teamId: 't1', teamName: 'T', syncToken: 'tok\r\nX-Bad: 1' }],
      ['syncToken with space', { ok: true, teamId: 't1', teamName: 'T', syncToken: 'tok bad' }],
      ['oversized syncToken', { ok: true, teamId: 't1', teamName: 'T', syncToken: 'x'.repeat(513) }],
      ['invalid hubDeploymentId', { ok: true, teamId: 't1', teamName: 'T', syncToken: 'tok', hubDeploymentId: 'bad id!' }],
    ])('rejects malformed hub join response (%s) with 502 invalid_hub_response and persists nothing', async (_label, hubBody) => {
      const fetcher = vi.fn(async () => jsonResp(200, hubBody));
      const res = makeRes();
      await handleFederationSpokeApi(
        makeReq('POST', '/api/team/join-remote', { hubUrl: 'http://hub.test:7891', inviteCode: 'INV' }),
        res,
        makeUrl('/api/team/join-remote'),
        { dataDir, fetcher: fetcher as any },
      );
      expect(res.statusCode).toBe(502);
      expect(parseJson(res)).toEqual({ ok: false, error: 'invalid_hub_response' });
      expect(listMemberships(dataDir)).toEqual([]);
    });

    it('sanitizes control characters and falls back/truncates teamName safely', async () => {
      const fetcher = vi.fn(async () => jsonResp(200, {
        ok: true,
        teamId: 'team_clean',
        teamName: '\r\n\t',
        syncToken: 'CLEAN_TOKEN',
      }));
      const res = makeRes();
      await handleFederationSpokeApi(
        makeReq('POST', '/api/team/join-remote', { hubUrl: 'http://hub.test:7891', inviteCode: 'INV' }),
        res,
        makeUrl('/api/team/join-remote'),
        { dataDir, fetcher: fetcher as any, refreshHubRosters: async () => [] },
      );
      expect(res.statusCode).toBe(200);
      expect(parseJson(res)).toEqual({ ok: true, hubUrl: 'http://hub.test:7891', teamId: 'team_clean', teamName: 'team_clean' });
      expect(listMemberships(dataDir)[0].teamName).toBe('team_clean');
    });

    it('returns 409 hub_identity_conflict when re-joining a pinned hub with a different hubDeploymentId', async () => {
      const selfId = getDeploymentIdentity(dataDir).deploymentId;
      addMembership(dataDir, {
        hubUrl: 'http://hub.test:7891',
        teamId: 'team_pin',
        teamName: 'Pinned',
        syncToken: 'OLD_TOK',
        deploymentId: selfId,
        hubDeploymentId: 'dep_original_hub',
      });
      const fetcher = vi.fn(async () => jsonResp(200, {
        ok: true,
        teamId: 'team_pin',
        teamName: 'Impostor',
        syncToken: 'NEW_TOK',
        hubDeploymentId: 'dep_impostor_hub',
      }));
      const res = makeRes();
      await handleFederationSpokeApi(
        makeReq('POST', '/api/team/join-remote', { hubUrl: 'http://hub.test:7891', inviteCode: 'INV' }),
        res,
        makeUrl('/api/team/join-remote'),
        { dataDir, fetcher: fetcher as any },
      );
      expect(res.statusCode).toBe(409);
      expect(parseJson(res)).toEqual({ ok: false, error: 'hub_identity_conflict' });
      expect(listMemberships(dataDir)[0].syncToken).toBe('OLD_TOK');
    });

    it('returns 409 hub_identity_conflict when existing membership is already flagged conflicted', async () => {
      const selfId = getDeploymentIdentity(dataDir).deploymentId;
      addMembership(dataDir, {
        hubUrl: 'http://hub.test:7891',
        teamId: 'team_conf',
        teamName: 'Conflicted',
        syncToken: 'OLD_TOK',
        deploymentId: selfId,
        hubIdentityConflict: true,
      });
      const fetcher = vi.fn(async () => jsonResp(200, {
        ok: true,
        teamId: 'team_conf',
        teamName: 'Rejoin',
        syncToken: 'NEW_TOK',
      }));
      const res = makeRes();
      await handleFederationSpokeApi(
        makeReq('POST', '/api/team/join-remote', { hubUrl: 'http://hub.test:7891', inviteCode: 'INV' }),
        res,
        makeUrl('/api/team/join-remote'),
        { dataDir, fetcher: fetcher as any },
      );
      expect(res.statusCode).toBe(409);
      expect(parseJson(res)).toEqual({ ok: false, error: 'hub_identity_conflict' });
      expect(listMemberships(dataDir)[0].syncToken).toBe('OLD_TOK');
    });

    it('still returns 200 after persisting membership if post-join roster refresh throws', async () => {
      const fetcher = vi.fn(async () => jsonResp(200, {
        ok: true,
        teamId: 'team_resilient',
        teamName: 'Resilient',
        syncToken: 'TOK_RES',
      }));
      const res = makeRes();
      await handleFederationSpokeApi(
        makeReq('POST', '/api/team/join-remote', { hubUrl: 'http://hub.test:7891', inviteCode: 'INV' }),
        res,
        makeUrl('/api/team/join-remote'),
        {
          dataDir,
          fetcher: fetcher as any,
          refreshHubRosters: async () => { throw new Error('transient_roster_boom'); },
        },
      );
      expect(res.statusCode).toBe(200);
      expect(parseJson(res)).toEqual({
        ok: true,
        hubUrl: 'http://hub.test:7891',
        teamId: 'team_resilient',
        teamName: 'Resilient',
      });
      expect(listMemberships(dataDir).map(m => m.teamId)).toEqual(['team_resilient']);
    });
  });

  describe('malformed URI path parameter decoding', () => {
    it.each([
      ['GET', '/api/team/local-bots/%E0%A4%A/role'],
      ['PUT', '/api/team/local-bots/%ZZ/capability'],
      ['PUT', '/api/team/hosted/%ZZ/feedback'],
      ['DELETE', '/api/team/hosted/%ZZ/members/dep_1'],
      ['DELETE', '/api/team/hosted/default/members/%E0%A4%A'],
      ['DELETE', '/api/team/hosted/%E0%A4%A'],
    ])('%s %s returns 400 bad_request instead of throwing URIError', async (method, path) => {
      const res = makeRes();
      const handled = await handleFederationSpokeApi(
        makeReq(method, path, {}),
        res,
        makeUrl(path),
        { dataDir },
      );
      expect(handled).toBe(true);
      expect(res.statusCode).toBe(400);
      expect(parseJson(res)).toEqual({ ok: false, error: 'bad_request' });
    });
  });

  describe('remote-board and remote-board-move timeout and network error mapping', () => {
    it('returns HTTP 504 with clean { ok: false, error: hub_timeout } (no leaked status field) on AbortError', async () => {
      const selfId = getDeploymentIdentity(dataDir).deploymentId;
      addMembership(dataDir, {
        hubUrl: 'http://hub.test:7891',
        teamId: 'default',
        teamName: 'T',
        syncToken: 'STOK',
        deploymentId: selfId,
      });
      const timeoutFetcher = vi.fn(async () => {
        const err: any = new Error('aborted');
        err.name = 'AbortError';
        throw err;
      });
      const key = 'http://hub.test:7891::default';

      const getRes = makeRes();
      await handleFederationSpokeApi(
        makeReq('GET', `/api/team/remote-board?key=${encodeURIComponent(key)}`),
        getRes,
        makeUrl(`/api/team/remote-board?key=${encodeURIComponent(key)}`),
        { dataDir, fetcher: timeoutFetcher as any },
      );
      expect(getRes.statusCode).toBe(504);
      const getBody = parseJson(getRes);
      expect(getBody).toEqual({ ok: false, error: 'hub_timeout' });
      expect('status' in getBody).toBe(false);

      const moveRes = makeRes();
      await handleFederationSpokeApi(
        makeReq('POST', '/api/team/remote-board-move', { key, sessionId: 's1', column: 'doing', position: 1 }),
        moveRes,
        makeUrl('/api/team/remote-board-move'),
        { dataDir, fetcher: timeoutFetcher as any },
      );
      expect(moveRes.statusCode).toBe(504);
      const moveBody = parseJson(moveRes);
      expect(moveBody).toEqual({ ok: false, error: 'hub_timeout' });
      expect('status' in moveBody).toBe(false);
    });

    it('returns HTTP 502 with clean { ok: false, error: hub_unreachable } (no leaked status field) on network failure', async () => {
      const selfId = getDeploymentIdentity(dataDir).deploymentId;
      addMembership(dataDir, {
        hubUrl: 'http://hub.test:7891',
        teamId: 'default',
        teamName: 'T',
        syncToken: 'STOK',
        deploymentId: selfId,
      });
      const failFetcher = vi.fn(async () => { throw new Error('ECONNREFUSED'); });
      const key = 'http://hub.test:7891::default';

      const getRes = makeRes();
      await handleFederationSpokeApi(
        makeReq('GET', `/api/team/remote-board?key=${encodeURIComponent(key)}`),
        getRes,
        makeUrl(`/api/team/remote-board?key=${encodeURIComponent(key)}`),
        { dataDir, fetcher: failFetcher as any },
      );
      expect(getRes.statusCode).toBe(502);
      const getBody = parseJson(getRes);
      expect(getBody).toEqual({ ok: false, error: 'hub_unreachable' });
      expect('status' in getBody).toBe(false);

      const moveRes = makeRes();
      await handleFederationSpokeApi(
        makeReq('POST', '/api/team/remote-board-move', { key, sessionId: 's1', column: 'doing', position: 1 }),
        moveRes,
        makeUrl('/api/team/remote-board-move'),
        { dataDir, fetcher: failFetcher as any },
      );
      expect(moveRes.statusCode).toBe(502);
      const moveBody = parseJson(moveRes);
      expect(moveBody).toEqual({ ok: false, error: 'hub_unreachable' });
      expect('status' in moveBody).toBe(false);
    });
  });
});
