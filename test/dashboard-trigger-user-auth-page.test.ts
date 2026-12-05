import React from 'react';
import TestRenderer, { act } from 'react-test-renderer';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { TriggerUserAuthPage } from '../src/dashboard/web/trigger-user-auth-page.js';

(globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;
const confirmation = vi.hoisted(() => ({ run: vi.fn(async (_options: unknown) => true) }));
vi.mock('../src/dashboard/web/confirm-modal.js', () => ({ confirm: confirmation.run }));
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
});
