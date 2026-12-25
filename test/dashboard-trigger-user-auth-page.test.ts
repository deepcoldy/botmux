import React from 'react';
import TestRenderer, { act } from 'react-test-renderer';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { TriggerUserAuthPage, matchesAuthStatusFilter } from '../src/dashboard/web/trigger-user-auth-page.js';
import { createDashboardTranslator } from '../src/dashboard/web/i18n.js';

(globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;
vi.mock('../src/dashboard/web/confirm-modal.js', () => ({ confirm: vi.fn(async (_options: unknown) => true) }));
import { confirm } from '../src/dashboard/web/confirm-modal.js';
const confirmation = { run: vi.mocked(confirm) };
const APP = 'cli_auth_one', OTHER_APP = 'cli_auth_two', OPEN = 'ou_auth_alice';
let renderer: TestRenderer.ReactTestRenderer;

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>(done => { resolve = done; });
  return { promise, resolve };
}
function roster(authorized = true) {
  return { ok: true, coverage: 'local-stores', summary: {
    total: 1, bytedcliAuthorized: Number(authorized), bytedcliUnknown: 0, larkAuthorized: 0, unattributed: 0,
  }, users: [{ openId: OPEN, userName: 'Alice', association: 'bot', coverage: 'local-stores',
    stores: { bytedcli: true, larkCli: false, userToken: false }, tools: {
      bytedcli: { state: authorized ? 'authorized' : 'needs-login', basis: 'provider-probe' },
      'lark-cli': { state: 'needs-login', basis: 'file-present' },
      'user-token': { state: 'needs-login', basis: 'expiry-check' },
    } }], };
}
function api() {
  const deletes: string[] = [];
  const reads: string[] = [];
  let authorized = true, failDelete = false, remoteFailure = false;
  let nextRead: Promise<Response> | undefined;
  vi.stubGlobal('location', { hash: '#/authorizations?bot=' + APP });
  vi.stubGlobal('fetch', vi.fn(async (input: string, init?: RequestInit) => {
    if (input === '/api/bots') return Response.json({ bots: [
      { larkAppId: APP, botName: 'Bot One' }, { larkAppId: OTHER_APP, botName: 'Bot Two' },
    ] });
    if (init?.method === 'DELETE') {
      deletes.push(input);
      if (failDelete) return Response.json({ ok: false, error: 'unavailable' }, { status: 503 });
      authorized = false;
      return Response.json({ ok: true, openId: OPEN,
        removed: { bytedcli: true, larkCli: false, userToken: false, meego: false }, identitiesDropped: 0,
        remoteLogout: { bytedcli: remoteFailure ? 'failed' : 'ok', larkCli: 'skipped' },
      });
    }
    reads.push(input);
    if (nextRead) { const response = nextRead; nextRead = undefined; return await response; }
    return Response.json(roster(authorized));
  }));
  return { deletes, reads, fail: () => { failDelete = true; }, remoteFail: () => { remoteFailure = true; },
    holdNextRead: (promise: Promise<Response>) => { nextRead = promise; } };
}
async function load() { await act(async () => { renderer = TestRenderer.create(React.createElement(TriggerUserAuthPage)); }); }
function revokeButton() { return renderer.root.findByProps({ 'data-revoke-user': OPEN }); }
async function revoke() { await act(async () => { await revokeButton().props.onClick(); }); }
afterEach(async () => {
  await act(async () => renderer?.unmount());
  vi.unstubAllGlobals(); confirmation.run.mockReset(); confirmation.run.mockResolvedValue(true);
});

describe('authorization management page', () => {
  it('reports an undeployed platform API without inventing empty authorization counts', async () => {
    api();
    const original = globalThis.fetch;
    vi.stubGlobal('fetch', (input: string, init?: RequestInit) => input === '/api/bots' ? original(input, init)
      : Promise.resolve(Response.json({ ok: false, error: 'platform_authorization_api_unavailable' }, { status: 503 })));
    await load();
    expect(renderer.root.findAllByProps({ 'data-auth-load-error': 'platform_authorization_api_unavailable' })).toHaveLength(1);
    expect(renderer.root.findAllByProps({ 'data-auth-stat': 'bytedcliAuthorized' })).toHaveLength(0);
  });
  it('shows platform-authorized people without local homes and revokes their machine permission by union id', async () => {
    const UNION = 'on_auth_platform_bob';
    const backend = api();
    let revoked = false;
    const platformFetch = globalThis.fetch;
    vi.stubGlobal('fetch', async (input: string, init?: RequestInit) => {
      if (input === '/api/bots') return platformFetch(input, init);
      if (init?.method === 'DELETE') {
        backend.deletes.push(input); revoked = true;
        return Response.json({ ok: true, unionId: UNION, scope: 'machine', revoked: true, cacheInvalidated: true, identitiesDropped: 0 });
      }
      return Response.json({ ok: true, coverage: 'platform-authorizations', summary: {
        total: 1, bytedcliAuthorized: Number(!revoked), bytedcliUnknown: 0, larkAuthorized: 0, unattributed: 0,
      }, users: [{ unionId: UNION, userName: 'Bob', association: 'bot', coverage: 'platform-authorizations', tools: {
        bytedcli: { state: revoked ? 'revoked' : 'authorized', basis: 'platform-record' },
        'lark-cli': { state: 'needs-login', basis: 'platform-record' },
      } }] });
    });
    await load();
    expect(renderer.root.findByProps({ 'data-auth-stat': 'bytedcliAuthorized' }).children).toEqual(['1']);
    await act(async () => { await renderer.root.findByProps({ 'data-revoke-user': UNION }).props.onClick(); });
    expect(backend.deletes).toEqual([`/api/bots/${APP}/trigger-user-auth/users/${UNION}`]);
    expect(renderer.root.findByProps({ 'data-auth-stat': 'bytedcliAuthorized' }).children).toEqual(['0']);
    expect(renderer.root.findAllByProps({ 'data-auth-notice': 'success' })).toHaveLength(1);
  });
  it('cancels without a write and refreshes actual authorization counts after a confirmed revoke', async () => {
    const backend = api(); await load();
    confirmation.run.mockResolvedValueOnce(false);
    await revoke(); expect(backend.deletes).toEqual([]);
    await revoke();
    expect(backend.deletes).toEqual([`/api/bots/${APP}/trigger-user-auth/users/${OPEN}`]);
    expect(renderer.root.findByProps({ 'data-auth-stat': 'bytedcliAuthorized' }).children).toEqual(['0']);
    expect(backend.reads).toHaveLength(2);
  });
  it('does not revoke under a different Bot when the selection changes during confirmation', async () => {
    const backend = api(); await load();
    const pending = deferred<boolean>(); confirmation.run.mockReturnValueOnce(pending.promise);
    let operation!: Promise<void>;
    await act(async () => { operation = revokeButton().props.onClick(); });
    await act(async () => { renderer.root.findByProps({ 'data-auth-bot-select': true }).props.onChange({ target: { value: OTHER_APP } }); });
    await act(async () => { pending.resolve(true); await operation; });
    expect(backend.deletes).toEqual([]);
  });
  it('reports failed revocations and remote logout failures without claiming complete success', async () => {
    const backend = api(); await load(); backend.fail(); await revoke();
    expect(renderer.root.findAllByProps({ 'data-auth-notice': 'error' })).toHaveLength(1);
    expect(renderer.root.findByProps({ 'data-auth-stat': 'bytedcliAuthorized' }).children).toEqual(['1']);
    renderer.unmount();
    const second = api(); await load(); second.remoteFail(); await revoke();
    expect(renderer.root.findAllByProps({ 'data-auth-notice': 'warning' })).toHaveLength(1);
  });
  it('ignores an older roster arriving after revocation and its fresh readback', async () => {
    const backend = api(); await load();
    const stale = deferred<Response>(); backend.holdNextRead(stale.promise);
    await act(async () => { renderer.root.findByProps({ 'data-auth-refresh': true }).props.onClick(); });
    await revoke();
    await act(async () => { stale.resolve(Response.json(roster(true))); });
    expect(renderer.root.findByProps({ 'data-auth-stat': 'bytedcliAuthorized' }).children).toEqual(['0']);
  });

  it('filters across all applicable tools (bytedcli, lark-cli, and local user-token) without hiding lark-only or user-token-only users', async () => {
    vi.stubGlobal('location', { hash: '#/authorizations?bot=' + APP });
    vi.stubGlobal('fetch', vi.fn(async (input: string) => {
      if (input === '/api/bots') return Response.json({ bots: [{ larkAppId: APP, botName: 'Bot One' }] });
      return Response.json({
        ok: true,
        coverage: 'local-stores',
        summary: { total: 4, bytedcliAuthorized: 1, bytedcliUnknown: 1, larkAuthorized: 2, unattributed: 0 },
        users: [
          {
            openId: 'ou_bytedcli_only', userName: 'BytedUser', association: 'bot', coverage: 'local-stores',
            stores: { bytedcli: true, larkCli: false, userToken: false },
            tools: {
              bytedcli: { state: 'authorized', basis: 'provider-probe' },
              'lark-cli': { state: 'needs-login', basis: 'file-present' },
              'user-token': { state: 'needs-login', basis: 'expiry-check' },
            },
          },
          {
            openId: 'ou_lark_only', userName: 'LarkUser', association: 'bot', coverage: 'local-stores',
            stores: { bytedcli: false, larkCli: true, userToken: false },
            tools: {
              bytedcli: { state: 'needs-login', basis: 'provider-probe' },
              'lark-cli': { state: 'authorized', basis: 'file-present' },
              'user-token': { state: 'needs-login', basis: 'expiry-check' },
            },
          },
          {
            openId: 'ou_token_only', userName: 'TokenUser', association: 'bot', coverage: 'local-stores',
            stores: { bytedcli: false, larkCli: false, userToken: true },
            tools: {
              bytedcli: { state: 'needs-login', basis: 'provider-probe' },
              'lark-cli': { state: 'needs-login', basis: 'file-present' },
              'user-token': { state: 'authorized', basis: 'expiry-check' },
            },
          },
          {
            openId: 'ou_unknown_only', userName: 'UnknownUser', association: 'bot', coverage: 'local-stores',
            stores: { bytedcli: true, larkCli: false, userToken: false },
            tools: {
              bytedcli: { state: 'unknown', basis: 'provider-probe' },
              'lark-cli': { state: 'needs-login', basis: 'file-present' },
              'user-token': { state: 'needs-login', basis: 'expiry-check' },
            },
          },
        ],
      });
    }));

    await load();
    const visibleIds = () => renderer.root
      .findAll(node => node.type === 'button' && typeof node.props['data-revoke-user'] === 'string')
      .map(node => node.props['data-revoke-user']);

    expect(visibleIds()).toEqual(['ou_bytedcli_only', 'ou_lark_only', 'ou_token_only', 'ou_unknown_only']);

    await act(async () => {
      renderer.root.findByProps({ 'data-auth-filter': true }).props.onChange({ target: { value: 'authorized' } });
    });
    expect(visibleIds()).toEqual(['ou_bytedcli_only', 'ou_lark_only', 'ou_token_only']);

    await act(async () => {
      renderer.root.findByProps({ 'data-auth-filter': true }).props.onChange({ target: { value: 'unknown' } });
    });
    expect(visibleIds()).toEqual(['ou_unknown_only']);

    expect(matchesAuthStatusFilter({
      unionId: 'on_platform_lark',
      association: 'bot',
      coverage: 'platform-authorizations',
      tools: {
        bytedcli: { state: 'revoked', basis: 'platform-record' },
        'lark-cli': { state: 'authorized', basis: 'platform-record' },
      },
    }, 'authorized')).toBe(true);
    expect(matchesAuthStatusFilter({
      unionId: 'on_platform_lark',
      association: 'bot',
      coverage: 'platform-authorizations',
      tools: {
        bytedcli: { state: 'revoked', basis: 'platform-record' },
        'lark-cli': { state: 'authorized', basis: 'platform-record' },
      },
    }, 'revoked')).toBe(true);

    // Platform roster rows have no user-token tool. When neither displayed tool
    // matches the filter, the coverage guard must yield false instead of reading
    // .state off an absent user-token entry (which would throw during render).
    const platformNoMatch = {
      unionId: 'on_platform_other',
      association: 'bot' as const,
      coverage: 'platform-authorizations' as const,
      tools: {
        bytedcli: { state: 'authorized' as const, basis: 'platform-record' as const },
        'lark-cli': { state: 'authorized' as const, basis: 'platform-record' as const },
      },
    };
    expect(() => matchesAuthStatusFilter(platformNoMatch, 'unknown')).not.toThrow();
    expect(matchesAuthStatusFilter(platformNoMatch, 'unknown')).toBe(false);
    expect(matchesAuthStatusFilter(platformNoMatch, 'revoked')).toBe(false);

    const zh = createDashboardTranslator('zh');
    const en = createDashboardTranslator('en');
    expect(zh('authUsers.filter')).toBe('授权状态');
    expect(en('authUsers.filter')).toBe('Authorization status');
    expect(zh('authUsers.subtitle')).toContain('白名单');
    expect(en('authUsers.subtitle')).toContain('allowlists');
  });
});
