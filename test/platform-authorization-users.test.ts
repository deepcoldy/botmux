import { createServer, type Server } from 'node:http';
import { afterEach, describe, expect, it } from 'vitest';
import { listConfiguredAuthorizationUsers, revokePlatformAuthorizationUser } from '../src/services/platform-authorization-users.js';
import { recordPerson } from '../src/services/person-directory.js';
import { readCliAuthEpoch } from '../src/services/cli-auth-epoch.js';
import { rememberProvenIdentityContent, recallProvenIdentityContent } from '../src/core/cli-identity.js';
import { homedir } from 'node:os';
import { join } from 'node:path';

let server: Server;
afterEach(async () => { if (server) await new Promise<void>(resolve => server.close(() => resolve())); });
async function backend(status = 200) {
  const calls: string[] = [];
  server = createServer((req, res) => {
    calls.push(`${req.method} ${req.url}`);
    expect(req.headers.authorization).toBe('Bearer test-machine-token');
    res.writeHead(status, { 'content-type': 'application/json' });
    res.end(JSON.stringify(req.method === 'DELETE' ? { ok: true, unionId: 'on_platform_member', machineId: 'machine-test', scope: 'machine', revoked: true } : {
      ok: true, coverage: 'platform-authorizations', machineId: 'machine-test', users: [{
        unionId: 'on_platform_member', name: 'Platform Member', sealed: 'secret-must-not-pass', credentials: [
          { tool: 'bytedcli', state: 'authorized', basis: 'team', authorizedAt: 1000, refreshExpiresAt: 2000, variables: 'secret-must-not-pass' },
        ],
      }],
    }));
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  return { calls, binding: { platformUrl: `http://127.0.0.1:${(server.address() as any).port}`, machineId: 'machine-test', machineToken: 'test-machine-token' } };
}
const input = { appId: 'cli_platform_inventory', brand: 'feishu' as const, policy: { enabled: true, capabilities: ['bytecloud'] as const, credentialSource: 'auto' as const } };

describe('platform-backed authorization management', () => {
  it('uses platform consent records in bound auto mode without probing or enumerating local logins', async () => {
    const fixture = await backend();
    const result = await listConfiguredAuthorizationUsers(input, { binding: fixture.binding });
    expect(fixture.calls).toEqual(['GET /v1/machine/credential-users?tools=bytedcli']);
    expect(result.coverage).toBe('platform-authorizations');
    expect(result.users).toHaveLength(1);
    expect(result.users[0]).toMatchObject({ unionId: 'on_platform_member', userName: 'Platform Member', tools: { bytedcli: { state: 'authorized', consentBasis: 'team' } } });
    expect(result.summary.bytedcliAuthorized).toBe(1);
    expect(JSON.stringify(result)).not.toContain('secret-must-not-pass');
  });
  it('fails visibly when the platform endpoint is not deployed instead of falling back to an empty local roster', async () => {
    const fixture = await backend(404);
    await expect(listConfiguredAuthorizationUsers(input, { binding: fixture.binding })).rejects.toMatchObject({ code: 'platform_authorization_api_unavailable' });
  });
  it('revokes machine permission and invalidates cached identities for all known apps without logging out personal vault credentials', async () => {
    const fixture = await backend();
    const openId = 'ou_platform_member';
    recordPerson(input.appId, openId, 'on_platform_member');
    const dataDir = join(homedir(), '.botmux', 'data');
    rememberProvenIdentityContent(dataDir, 'platform-test', 'turn', 'bytedcli', `BOTMUX_IDENTITY_OPEN_ID='${openId}'\nBOTMUX_IDENTITY_MODE='user'`);
    const before = readCliAuthEpoch(openId);
    const result = await revokePlatformAuthorizationUser({ unionId: 'on_platform_member', sessionDataDir: dataDir }, { binding: fixture.binding });
    expect(result).toMatchObject({ ok: true, scope: 'machine', revoked: true, cacheInvalidated: true });
    expect(fixture.calls).toEqual(['DELETE /v1/machine/credential-users/on_platform_member']);
    expect(readCliAuthEpoch(openId)).toBeGreaterThan(before);
    expect(recallProvenIdentityContent(dataDir, 'platform-test', 'turn', 'bytedcli')).toBeUndefined();
  });
  it('does not retire caches when remote revocation has not succeeded', async () => {
    const fixture = await backend(503);
    const before = readCliAuthEpoch('on_platform_member');
    await expect(revokePlatformAuthorizationUser({ unionId: 'on_platform_member', sessionDataDir: join(homedir(), '.botmux', 'data') }, { binding: fixture.binding })).rejects.toThrow();
    expect(readCliAuthEpoch('on_platform_member')).toBe(before);
  });
});
