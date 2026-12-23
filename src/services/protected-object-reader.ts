import type { ProtectedToolCaller } from './protected-tool-confirmation.js';

interface ReaderShareRequest {
  path: { token: string };
  params: { type: 'docx' | 'bitable'; need_notification: false };
  data: { members: Array<{ member_type: 'openid'; member_id: string; perm: 'view'; type: 'user' }> };
}

export async function ensureProtectedObjectReader(input: {
  object: { kind: 'document' | 'base'; id: string };
  caller: ProtectedToolCaller;
  isCurrent: () => boolean;
  canView: () => Promise<boolean>;
  getClient: (appId: string) => { drive: { permissionMember: { batchCreate: (request: ReaderShareRequest) => Promise<{
    code?: number; data?: { members?: Array<{ member_type: string; member_id: string; perm: string }> };
  }> } } };
}): Promise<boolean> {
  const object = { ...input.object }, caller = { ...input.caller };
  if (!input.isCurrent() || !/^cli_[A-Za-z0-9_-]{1,200}$/.test(caller.appId)
    || !/^ou_[A-Za-z0-9_-]{1,200}$/.test(caller.openId) || !/^[A-Za-z0-9_-]{1,200}$/.test(object.id)
    || !['document', 'base'].includes(object.kind)) return false;
  try {
    if (await input.canView()) return input.isCurrent();
    if (!input.isCurrent()) return false;
    const result = await input.getClient(caller.appId).drive.permissionMember.batchCreate({
      path: { token: object.id }, params: { type: object.kind === 'base' ? 'bitable' : 'docx', need_notification: false },
      data: { members: [{ member_type: 'openid', member_id: caller.openId, perm: 'view', type: 'user' }] },
    });
    if (!input.isCurrent() || result.code !== 0 || !result.data?.members?.some(member =>
      member.member_type === 'openid' && member.member_id === caller.openId && member.perm === 'view')) return false;
    return await input.canView() && input.isCurrent();
  } catch { return false; }
}
