import { waitForLarkDocumentOperation } from './lark-document-budget.js';
import { getBotClient } from '../bot-registry.js';
import { resolveVerifiedUserIdentity } from '../im/lark/identity-cache.js';
import { larkHosts, type Brand } from '../im/lark/lark-hosts.js';
import { resolveMachineLarkUserCredential } from '../services/lark-machine-user-credential.js';

export interface LarkDocumentRecipient {
  memberType: 'openid' | 'email';
  memberId: string;
  /** Verified open_id in the target Bot application, used to verify owner after transfer. */
  openId: string;
  source: 'requester' | 'machine';
}
interface MachineCredential { appId: string; brand: Brand; credential: string; userOpenId: string; userName: string }
interface MachineInfo { open_id?: string; email?: string; enterprise_email?: string }
interface RecipientDeps {
  resolveHuman: (appId: string, openId: string) => Promise<{ openId: string; type: 'user' } | undefined>;
  resolveMachine: () => Promise<MachineCredential>;
  userInfo?: (machine: MachineCredential) => Promise<MachineInfo>;
  mapEmail?: (appId: string, email: string) => Promise<string | undefined>;
}
export async function resolveLarkDocumentRecipient(input: { appId: string; brand: Brand; personOpenId?: string; signal?: AbortSignal },
  deps: RecipientDeps = { resolveHuman: (appId, openId) => resolveVerifiedUserIdentity(appId, openId, { signal: input.signal ?? AbortSignal.timeout(15_000) }), resolveMachine: () => resolveMachineLarkUserCredential({ signal: input.signal }) }): Promise<LarkDocumentRecipient> {
  const wait = <T>(operation: () => Promise<T>) => waitForLarkDocumentOperation(operation, input.signal);
  if (input.personOpenId) {
    const human = await wait(() => deps.resolveHuman(input.appId, input.personOpenId!));
    if (!human || human.type !== 'user' || human.openId !== input.personOpenId) throw new Error('document_delivery_recipient_unverified');
    return { memberType: 'openid', memberId: human.openId, openId: human.openId, source: 'requester' };
  }
  const machine = await wait(() => deps.resolveMachine());
  if (machine.brand !== input.brand) throw new Error('document_delivery_machine_brand_mismatch');
  const info = await wait(() => (deps.userInfo ?? (async (credential: MachineCredential) => {
    const res = await fetch(`${larkHosts(credential.brand).openApi}/open-apis/authen/v1/user_info`, {
      headers: { authorization: `Bearer ${credential.credential}` }, signal: input.signal ?? AbortSignal.timeout(15_000),
    });
    const data = await wait(() => res.json()) as { code?: number; data?: MachineInfo };
    if (!res.ok || data.code !== 0 || !data.data) throw new Error('document_delivery_machine_user_info_unavailable');
    return data.data;
  }))(machine));
  if (!/^ou_[A-Za-z0-9_-]+$/.test(machine.userOpenId) || info.open_id !== machine.userOpenId) throw new Error('document_delivery_machine_identity_mismatch');
  const recheck = async () => {
    const current = await wait(() => deps.resolveMachine());
    if (current.appId !== machine.appId || current.userOpenId !== machine.userOpenId || current.brand !== machine.brand) throw new Error('document_delivery_machine_login_changed');
  };
  await recheck();
  if (machine.appId === input.appId) return { memberType: 'openid', memberId: info.open_id, openId: info.open_id, source: 'machine' };
  const email = (info.enterprise_email || info.email || '').trim();
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) throw new Error('document_delivery_machine_email_unavailable');
  const target = await wait(() => (deps.mapEmail ?? (async (appId: string, address: string) => {
    const result = await getBotClient(appId).contact.user.batchGetId({ data: { emails: [address] }, params: { user_id_type: 'open_id' } });
    const users = result.code === 0 ? result.data?.user_list : undefined;
    return users?.find(user => user.email?.toLowerCase() === address.toLowerCase())?.user_id;
  }))(input.appId, email));
  if (!target || !/^ou_[A-Za-z0-9_-]+$/.test(target)) throw new Error('document_delivery_machine_target_unverified');
  await recheck();
  return { memberType: 'email', memberId: email, openId: target, source: 'machine' };
}
