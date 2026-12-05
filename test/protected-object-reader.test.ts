import { describe, expect, it, vi } from 'vitest';
import { ensureProtectedObjectReader } from '../src/services/protected-object-reader.js';
import type { ProtectedToolCaller } from '../src/services/protected-tool-confirmation.js';

const caller: ProtectedToolCaller = { appId: 'cli_bound', sessionId: 'session_private', openId: 'ou_current_person',
  unionId: 'on_current_person', turnId: 'om_current_turn' };
type ReaderInput = Parameters<typeof ensureProtectedObjectReader>[0];
type ReaderRequest = Parameters<ReturnType<ReaderInput['getClient']>['drive']['permissionMember']['batchCreate']>[0];
function fixture() {
  let current = true;
  const events: string[] = [];
  const canView = vi.fn(async () => { events.push('view'); return false; });
  const batchCreate = vi.fn(async (_request: ReaderRequest) => {
    events.push('share'); return { code: 0, data: { members: [{ member_type: 'openid', member_id: caller.openId, perm: 'view' }] } };
  });
  const getClient = vi.fn(() => ({ drive: { permissionMember: { batchCreate } } }));
  const input: ReaderInput = { object: { kind: 'document', id: 'created_private' }, caller: { ...caller },
    isCurrent: () => current, canView, getClient };
  return { input, canView, batchCreate, getClient, events, invalidate: () => { current = false; } };
}

describe('host-protected caller view access', () => {
  it.each([['document', 'docx'], ['base', 'bitable']] as const)('grants only the exact current human view on a %s then verifies human permission', async (kind, type) => {
    const f = fixture(); f.input.object.kind = kind;
    f.canView.mockImplementationOnce(async () => { f.events.push('view'); return false; })
      .mockImplementationOnce(async () => { f.events.push('view'); return true; });
    expect(await ensureProtectedObjectReader(f.input)).toBe(true);
    expect(f.getClient).toHaveBeenCalledExactlyOnceWith(caller.appId);
    expect(f.batchCreate).toHaveBeenCalledExactlyOnceWith({ path: { token: 'created_private' }, params: { type, need_notification: false },
      data: { members: [{ member_type: 'openid', member_id: caller.openId, perm: 'view', type: 'user' }] } });
    expect(f.events).toEqual(['view', 'share', 'view']);
  });

  it('does not grant anything when the current human already has view permission', async () => {
    const f = fixture(); f.canView.mockResolvedValueOnce(true);
    expect(await ensureProtectedObjectReader(f.input)).toBe(true);
    expect(f.getClient).not.toHaveBeenCalled();
    expect(f.batchCreate).not.toHaveBeenCalled();
    expect(f.canView).toHaveBeenCalledOnce();
  });

  it('does not confuse a bot sharing acknowledgment with the actual human ability to view', async () => {
    const f = fixture();
    expect(await ensureProtectedObjectReader(f.input)).toBe(false);
    expect(f.batchCreate).toHaveBeenCalledOnce();
    expect(f.canView).toHaveBeenCalledTimes(2);
  });

  it.each([
    { code: 99991672, data: { members: [{ member_type: 'openid', member_id: caller.openId, perm: 'view' }] } },
    { code: 0 }, { code: 0, data: {} }, { code: 0, data: { members: [] } },
    { code: 0, data: { members: [{ member_type: 'openid', member_id: 'ou_other', perm: 'view' }] } },
    { code: 0, data: { members: [{ member_type: 'unionid', member_id: caller.openId, perm: 'view' }] } },
    { code: 0, data: { members: [{ member_type: 'openid', member_id: caller.openId, perm: 'edit' }] } },
    { code: 0, data: { members: [{ member_type: 'openid', member_id: caller.openId, perm: 'full_access' }] } },
  ])('rejects non-exact principal/view-only acknowledgments %j', async result => {
    const f = fixture(); f.batchCreate.mockResolvedValueOnce(result as never);
    expect(await ensureProtectedObjectReader(f.input)).toBe(false);
    expect(f.canView).toHaveBeenCalledOnce();
  });

  it.each(['initial', 'precheck', 'share', 'postcheck'])('fails closed when authority changes during %s', async phase => {
    const f = fixture();
    if (phase === 'initial') f.invalidate();
    if (phase === 'precheck') f.canView.mockImplementationOnce(async () => { f.invalidate(); return false; });
    if (phase === 'share') f.batchCreate.mockImplementationOnce(async () => { f.invalidate(); return { code: 0,
      data: { members: [{ member_type: 'openid', member_id: caller.openId, perm: 'view' }] } }; });
    if (phase === 'postcheck') f.canView.mockResolvedValueOnce(false).mockImplementationOnce(async () => { f.invalidate(); return true; });
    expect(await ensureProtectedObjectReader(f.input)).toBe(false);
    if (phase === 'initial' || phase === 'precheck') expect(f.getClient).not.toHaveBeenCalled();
  });

  it.each(['app', 'open', 'object', 'kind'])('rejects malformed %s before permission lookup or sharing', async field => {
    const f = fixture();
    if (field === 'app') f.input.caller.appId = 'unbound';
    if (field === 'open') f.input.caller.openId = 'on_other';
    if (field === 'object') f.input.object.id = '../foreign';
    if (field === 'kind') f.input.object.kind = 'resource' as never;
    expect(await ensureProtectedObjectReader(f.input)).toBe(false);
    expect(f.canView).not.toHaveBeenCalled();
    expect(f.getClient).not.toHaveBeenCalled();
  });

  it.each(['precheck', 'share', 'postcheck', 'client'])('does not expose %s provider failures', async phase => {
    const f = fixture();
    if (phase === 'precheck') f.canView.mockRejectedValueOnce(new Error('private provider configuration'));
    if (phase === 'share') f.batchCreate.mockRejectedValueOnce(new Error('provider password'));
    if (phase === 'postcheck') f.canView.mockResolvedValueOnce(false).mockRejectedValueOnce(new Error('user token'));
    if (phase === 'client') f.getClient.mockImplementationOnce(() => { throw new Error('app secret'); });
    expect(await ensureProtectedObjectReader(f.input)).toBe(false);
  });

  it('snapshots the original app/user/object instead of accepting changed inputs during SDK await', async () => {
    const f = fixture();
    f.batchCreate.mockImplementationOnce(async () => {
      f.input.caller.appId = 'cli_foreign'; f.input.caller.openId = 'ou_foreign'; f.input.object.id = 'foreign_object';
      return { code: 0, data: { members: [{ member_type: 'openid', member_id: 'ou_foreign', perm: 'view' }] } };
    });
    expect(await ensureProtectedObjectReader(f.input)).toBe(false);
    expect(f.getClient).toHaveBeenCalledExactlyOnceWith(caller.appId);
    expect(f.batchCreate.mock.calls[0][0]).toMatchObject({ path: { token: 'created_private' },
      data: { members: [{ member_id: caller.openId, perm: 'view' }] } });
  });
});
