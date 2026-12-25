import { AUTH_PROVIDERS, type AuthProvider } from '../core/provider-auth-request.js';
import { MEEGO_TENANTS, type MeegoTenant } from '../services/bytedcli-home.js';
import { reasonTag } from '../core/refusal-reasons.js';

export const AUTH_REQUEST_USAGE = `用法: botmux auth request [--scope "<scope1 scope2,...>"] [--allow-unknown] [--json]
      botmux auth request --provider <meego|bytedcli|lark-cli> [--tenant dcar] [--json]
      botmux auth check --scope "<scope1 scope2,...>" [--allow-unknown] [--json]
      botmux auth wait --request-id <id> [--json]

为当前会话的本轮发起人生成飞书授权链接，或只读检查本轮用户对本应用的飞书权限是否已就绪。
--scope 指定本次所需权限，以空格或逗号分隔；request 省略时使用默认授权，check 必填。
--allow-unknown (或 --force) 允许放行未录入静态清单的合法格式权限（运行时逃生通道）。
check 为纯只读检查：绝不发起授权或发送链接，退出码 0 表示所需权限全部已就绪（status=ready），退出码 1 表示缺少权限、需重新授权或无法本地核验（如平台托管凭据）。
补授权前先核对当前任务已确定的操作，把所需的多个权限合并到一次 --scope 请求，不要逐项发链接或申请无关权限。
私聊和群聊都会由 botmux 直接给发起人投递交互授权卡片：私聊发到原会话，群聊优先私聊发起人，失败时尝试群内仅本人可见卡片。返回 delivery=inline/dm/ephemeral，不返回 authUrl；Agent 不要复制或转述授权链接，可用 auth wait 等待授权就绪。
Daemon 自动完成授权；本轮结束后，用户也可在有效期内授权，再发消息恢复操作。
wait 每 2 秒查询一次，最多等待 5 分钟，返回 JSON。
--provider 由 bytedcli 包装脚本调用：botmux 把 Meego / ByteCloud 授权链接直接私下发给本轮发起人，只输出一句不含链接的说明。
--tenant 仅用于 Meego，取值同 bytedcli meego login --tenant。
--unattended 由包装脚本在无人值守的运行里调用：只把授权链接私下发给任务执行人（同一链接不重复发），不等待、不返回链接。
退出码 0 已授权，3 尚未授权（链接已发出或发不出去，或本人已授权但这台机器没存上），4 授权服务暂不可用，5 无人值守的授权入口没能送达任务执行人。`;

export type ParsedAuthArgs =
  | { help: true }
  | { help: false; command: 'request'; scopes: string[]; allowUnknown: boolean; provider?: AuthProvider | 'lark-cli'; tenant?: MeegoTenant; json?: boolean; unattended?: boolean }
  | { help: false; command: 'check'; scopes: string[]; allowUnknown: boolean }
  | { help: false; command: 'wait'; requestId: string };

export function parseAuthRequestArgs(args: string[]): ParsedAuthArgs {
  if (args.length === 1 && args[0] === '--help'
    || args.length === 2 && ['request', 'check', 'wait'].includes(args[0]) && args[1] === '--help') {
    return { help: true };
  }
  const command = args[0];
  if (command !== 'request' && command !== 'check' && command !== 'wait') {
    throw new Error('需要 auth request、auth check 或 auth wait 子命令');
  }
  let scopes: string[] | undefined;
  let requestId: string | undefined;
  let provider: AuthProvider | 'lark-cli' | undefined;
  let tenant: MeegoTenant | undefined;
  let unattended = false;
  let json = false;
  let allowUnknown = false;
  for (let index = 1; index < args.length; index++) {
    const argument = args[index];
    if (argument === '--json' && !json) {
      json = true;
    } else if ((command === 'request' || command === 'check') && (argument === '--allow-unknown' || argument === '--force') && !allowUnknown) {
      allowUnknown = true;
    } else if ((command === 'request' || command === 'check') && argument === '--scope' && scopes === undefined) {
      const value = args[++index];
      if (!value || value.startsWith('-')) throw new Error('--scope 需要权限名称');
      scopes = [...new Set(value.split(/[\s,]+/).filter(Boolean))];
      if (scopes.length === 0) throw new Error('--scope 需要权限名称');
    } else if (command === 'request' && argument === '--provider' && provider === undefined) {
      const value = args[++index];
      if (!AUTH_PROVIDERS.includes(value as AuthProvider) && value !== 'lark-cli') throw new Error(`--provider 只支持 ${AUTH_PROVIDERS.join(' / ')} / lark-cli`);
      provider = value as AuthProvider | 'lark-cli';
    } else if (command === 'request' && argument === '--unattended' && !unattended) {
      unattended = true;
    } else if (command === 'request' && argument === '--tenant' && tenant === undefined) {
      const value = args[++index];
      if (!MEEGO_TENANTS.includes(value as MeegoTenant)) throw new Error(`--tenant 只支持 ${MEEGO_TENANTS.join(' / ')}`);
      tenant = value as MeegoTenant;
    } else if (command === 'wait' && argument === '--request-id' && requestId === undefined) {
      requestId = args[++index]?.trim();
      if (!requestId || requestId.startsWith('-')) throw new Error('--request-id 需要授权请求 ID');
    } else {
      throw new Error(`未知或重复参数: ${argument}`);
    }
  }
  if (command === 'wait') {
    if (!requestId) throw new Error('--request-id 需要授权请求 ID');
    return { help: false, command, requestId };
  }
  if (command === 'check') {
    if (!scopes || scopes.length === 0) throw new Error('--scope 需要权限名称');
    return { help: false, command, scopes, allowUnknown };
  }
  if (provider && (scopes || allowUnknown)) throw new Error('--provider 不能和 --scope / --allow-unknown 一起用');
  if (unattended && !provider) throw new Error('--unattended 只能和 --provider 一起用');
  if (tenant && provider !== 'meego') throw new Error('--tenant 只能和 --provider meego 一起用');
  return { help: false, command, scopes: scopes ?? [], allowUnknown, ...(provider ? { provider, json, ...(tenant ? { tenant } : {}), ...(unattended ? { unattended } : {}) } : {}) };
}

/** Exit status of `auth request --provider`, which the bytedcli wrapper reads. */
export function providerAuthExitCode(ok: boolean, status: unknown): number {
  if (!ok) return status === 'refused' ? 3 : 1;
  switch (status) {
    case 'ready': return 0;
    case 'delivered': case 'pending': case 'undeliverable': case 'not_saved': return 3;
    case 'undelivered': case 'platform_undelivered': return 5;
    case 'unavailable': return 4;
    default: return 1;
  }
}

/** The `[reason=…]` line printed after a provider answer, so a caller can tell
 *  "an entry went to the person" and "the provider is down" from refusals that
 *  are not about authorization. Decided from the status, not the exit code: a
 *  request botmux refused to start (delegated turn, unbound host, …) also
 *  exits 3, yet no entry went anywhere, so it carries no tag. */
export function providerAuthAnswerTag(ok: boolean, status: unknown): string | undefined {
  if (!ok) return undefined;
  switch (status) {
    case 'delivered': case 'pending': case 'undeliverable': return reasonTag('authorization_requested');
    case 'unavailable': return reasonTag('authorization_unavailable');
    case 'not_saved': return reasonTag('authorization_not_saved');
    default: return undefined;
  }
}
