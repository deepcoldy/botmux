/**
 * The set of Lark USER scopes that actually exist.
 *
 * Worth validating against rather than trusting the caller: a misspelled scope
 * does not degrade gracefully. Feishu rejects the whole authorize URL with
 * 20043, so the person is handed a link that simply fails to open — with no
 * indication that one word in it was wrong. That has already happened here once
 * (commit 487e297d: a bare `docs:document.comment`, which is not a real scope).
 *
 * The generated `botmux setup` catalog supplies the default names. Additional
 * names below are accepted at runtime without adding them to app setup.
 */
// Import attribute rather than a runtime read: this is how cli.ts already
// bundles the same file, so the catalog travels with the build (including the
// compiled binary) instead of depending on a path that exists only in a source
// checkout.
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import scopeManifest from '../setup/lark-scopes.json' with { type: 'json' };
import type { Brand } from '../im/lark/lark-hosts.js';

const USER_SCOPES: ReadonlySet<string> = new Set(
  (scopeManifest as { scopes?: { user?: string[] } }).scopes?.user ?? [],
);

/** 用 User Token 下载消息里的图片/文件需要的权限。 */
export const RESOURCE_DOWNLOAD_OAUTH_SCOPES: readonly string[] = ['im:resource'];

/**
 * 高敏用户权限：以用户本人身份发送消息（`im:message.send_as_user`）。
 *
 * 持有它的 token 可以冒充授权人发出消息，因此比普通读写权限更敏感：绝不进
 * `src/setup/lark-scopes.json` 的默认 user 桶（新建 Bot 模板、setup、默认
 * `/login` 都不得申请），也不并入任何功能桶的默认追加集；只能由本人显式
 * `/login --scope im:message.send_as_user` 或平台按需授权卡片逐次申请。
 */
export const SEND_AS_USER_OAUTH_SCOPES: readonly string[] = ['im:message.send_as_user'];

/**
 * 以用户本人身份读取私聊消息（`im:message.p2p_msg:get_as_user`）。
 *
 * 与 {@link SEND_AS_USER_OAUTH_SCOPES} 同为按需权限：不进默认 /login，只有本人
 * 显式申请并真正拿到后才随该用户 token 延续。它会声明在应用的 user 权限清单中，
 * 以便原生分身按需增量授权时无需企业管理员审批。
 */
export const P2P_MSG_GET_AS_USER_OAUTH_SCOPES: readonly string[] = [
  'im:message.p2p_msg:get_as_user',
];

/**
 * 以用户本人身份读取群聊消息（`im:message.group_msg:get_as_user`）。
 *
 * 历史上它只做名称放行（老应用/显式申请/可选回退）；原生分身落地后，统一按
 * 按需权限管理：不进默认 /login，仅显式授权过才延续。它与私聊读取一样声明在
 * 应用的 user 权限清单中，供平台模式做零审批增量授权。
 */
export const GROUP_MSG_GET_AS_USER_OAUTH_SCOPES: readonly string[] = [
  'im:message.group_msg:get_as_user',
];

const PRIVATE_BOT_P2P_READ_OAUTH_SCOPES: readonly string[] = [
  'im:chat:read',
  ...P2P_MSG_GET_AS_USER_OAUTH_SCOPES,
];

/**
 * 私有 Bot 原生私聊的收件与表情回执权限包（不含高敏代发权限）：
 *
 * - `im:chat:read`：读取会话信息（已在应用默认清单中，但默认 /login 不申请）；
 * - {@link P2P_MSG_GET_AS_USER_OAUTH_SCOPES}：以用户身份读取私聊消息；
 * - `im:message.reactions:write_only`：以用户本人身份贴/撤表情回执。
 *
 * 平台出站模式的 P2P 就绪只检查这三项；Dashboard 增量授权会另行追加群聊读取。
 * 最终回复复用中心平台已审批的 send_as_user。
 */
export const PRIVATE_BOT_P2P_READ_AND_REACT_OAUTH_SCOPES: readonly string[] = [
  ...PRIVATE_BOT_P2P_READ_OAUTH_SCOPES,
  'im:message.reactions:write_only',
];

/**
 * 私有 Bot 原生群聊的读取与表情回执权限包。群聊就绪不依赖私聊读取权限；
 * 与私聊共用的会话读取和表情权限会分别投影到两组状态中。
 */
export const PRIVATE_BOT_GROUP_READ_AND_REACT_OAUTH_SCOPES: readonly string[] = [
  'im:chat:read',
  ...GROUP_MSG_GET_AS_USER_OAUTH_SCOPES,
  'im:message.reactions:write_only',
];

/**
 * 平台模式的一键增量授权包：会话读取、私聊读取、群聊读取和表情回执四项零审批
 * 权限。它只用于 Dashboard 发起授权；P2P poller 的就绪检查仍使用上面的三项包，
 * 因而旧版三项授权不会被群聊能力反向阻断。绝不包含 send_as_user。
 */
export const PRIVATE_BOT_PLATFORM_READ_AND_REACT_OAUTH_SCOPES: readonly string[] = [
  'im:chat:read',
  ...P2P_MSG_GET_AS_USER_OAUTH_SCOPES,
  ...GROUP_MSG_GET_AS_USER_OAUTH_SCOPES,
  'im:message.reactions:write_only',
];

/**
 * 私有 Bot 自己代发时的完整显式授权包。只有不经过中心平台出站的纯私有
 * Bot 原生私聊才额外申请 {@link SEND_AS_USER_OAUTH_SCOPES}。
 *
 * 两种入口都不进默认 `/login`，也不因此改动新建 Bot 的审批面。
 */
export const PRIVATE_BOT_P2P_SUBSTITUTE_OAUTH_SCOPES: readonly string[] = [
  ...PRIVATE_BOT_P2P_READ_OAUTH_SCOPES,
  ...SEND_AS_USER_OAUTH_SCOPES,
  'im:message.reactions:write_only',
];

/** Select the private Bot grant from the frozen native-turn outbound channel. */
export function privateBotP2pSubstituteScopes(
  transport: 'platform' | 'private-bot',
): readonly string[] {
  return transport === 'platform'
    ? PRIVATE_BOT_P2P_READ_AND_REACT_OAUTH_SCOPES
    : PRIVATE_BOT_P2P_SUBSTITUTE_OAUTH_SCOPES;
}

/**
 * 按需授权的用户权限：不进 /login 默认集；旧 token 里随默认集带来的不随后续授权延续，
 * 只有本人显式申请并拿到过的才延续（见 user-token.ts 的 authorizationScopes）。
 *
 * 用户身份的 `im:resource` 要企业管理员审批。一次授权只要包含应用尚未开通的用户权限，
 * 飞书会在授权页自动生成「Scope Authorization」版本并把本次申请里的这类权限一起放进去，
 * 带上它整个版本就卡在企业管理员审核（实测取消这一项后版本随即通过）。botmux 的权限清单
 * 本来也只给它开应用身份（lark-scopes.json 的 user 桶里没有它）。
 *
 * `im:message.send_as_user` 同为高敏按需权限：它不在默认 user 桶、不随普通 /login
 * 申请，也不随「只追加文档/多维表格等其它 scope」的增量授权偷偷延续。只有本人在某次
 * 显式申请中真正拿到（记进 token 的 onDemandScopes），之后的授权才把它一并带上，
 * 既不偷偷申请、也不意外降权。
 *
 * `im:message.p2p_msg:get_as_user` / `im:message.group_msg:get_as_user` 是用户态
 * 消息读取权限，按同一套按需语义管理：默认 /login 不申请，未显式授权过的旧 token
 * 里带着它们也不随增量授权延续。
 */
export const ON_DEMAND_USER_SCOPES: readonly string[] = [
  ...RESOURCE_DOWNLOAD_OAUTH_SCOPES,
  ...SEND_AS_USER_OAUTH_SCOPES,
  ...P2P_MSG_GET_AS_USER_OAUTH_SCOPES,
  ...GROUP_MSG_GET_AS_USER_OAUTH_SCOPES,
];

/**
 * 飞书确有用户身份、需要显式名称放行的 scope。多数不在默认 user 清单中，避免建
 * bot 时申请；原生分身的 P2P/群消息读取虽声明在应用清单中，也仍按 ON_DEMAND_USER_SCOPES
 * 阻止默认 /login 自动申请。
 *
 * 这里只放行名称校验；是否影响旧 token 续权由 ON_DEMAND_USER_SCOPES 单独决定。
 * 从默认 user 清单移除的历史合法项可以留在这里，切勿因此加入 ON_DEMAND_USER_SCOPES。
 */
const EXTRA_USER_SCOPES: ReadonlySet<string> = new Set([
  'im:chat',
  'im:chat:readonly',
  // 用户态消息读取：显式放行名称校验（/login --scope、auth-request、平台按需授权）。
  // 虽然声明在应用 user 清单中，仍不进默认 /login；续权/降权语义由
  // ON_DEMAND_USER_SCOPES 单独决定。
  ...P2P_MSG_GET_AS_USER_OAUTH_SCOPES,
  ...GROUP_MSG_GET_AS_USER_OAUTH_SCOPES,
  // 高敏按需权限：显式放行名称校验（/login --scope、auth-request、平台按需授权），
  // 但不进默认清单；续权/降权语义由 ON_DEMAND_USER_SCOPES 单独决定。
  'im:message.send_as_user',
  'docs:document.comment:update',
  'docx:document.block:convert',
  'minutes:minutes.artifacts:read',
  'minutes:minutes.basic:read',
  'minutes:minutes.media:export',
  'minutes:minutes.search:read',
  'minutes:minutes.transcript:export',
  'minutes:minutes:readonly',
  'vc:meeting.search:read',
  'vc:note:read',
  'vc:record:readonly',
  ...ON_DEMAND_USER_SCOPES,
]);

/**
 * 默认清单里，国际版 Lark 开发者后台「批量导入/导出权限」不接受的权限项（逐个粘贴实测）。
 * 混进任何一个，「下一步」就一直置灰、也不提示是哪一个，整份清单都导不进去。
 */
export const LARK_UNSUPPORTED_IMPORT_SCOPES: Readonly<Record<'tenant' | 'user', readonly string[]>> = {
  tenant: [
    'ai:llpp:task_execute',
    'audio_video_ai:meeting_assistance',
    'auth:user_access_token:read',
    'comment_sdk:comment_sdk',
    'component:url_preview',
    'docs:event.document_deleted:read',
    'docs:event.document_edited:read',
    'docs:event.document_opened:read',
    'docs_tool:docs_tool',
    'document_ai:kie:llm',
    'drive:file.like:readonly',
    'event:failed_event:readonly',
    'im:chat.access_event.bot_p2p_chat:read',
    'space:document:create',
    'vc:meeting.bot.realtime:write',
  ],
  user: [
    'comment_sdk:comment_sdk',
    'docs:component',
    'docs:event.document_deleted:read',
    'docs:event.document_edited:read',
    'docs:event.document_opened:read',
    'docs_tool:docs_tool',
    'drive:file.like:readonly',
    'im:chat.access_event.bot_p2p_chat:read',
    'im:message.urgent.status:write',
    'space:document:create',
  ],
};

/** 给用户粘贴到开发者后台批量导入的默认清单：飞书原样，Lark 去掉 {@link LARK_UNSUPPORTED_IMPORT_SCOPES}。 */
export function importScopeManifestForBrand(brand: Brand): typeof scopeManifest {
  if (brand !== 'lark') return scopeManifest;
  const keep = (bucket: 'tenant' | 'user') => {
    const rejected = new Set(LARK_UNSUPPORTED_IMPORT_SCOPES[bucket]);
    return scopeManifest.scopes[bucket].filter(name => !rejected.has(name));
  };
  return { ...scopeManifest, scopes: { ...scopeManifest.scopes, tenant: keep('tenant'), user: keep('user') } };
}

/**
 * 手动导入清单写到用户配置目录（`~/.botmux/`）时的文件名。
 *
 * 飞书沿用历史路径 `lark-scopes.json`（`__selfcheck`、fs-policy 白名单、既有文档
 * 与用户习惯都认它）；Lark 国际版的清单内容不同（剔除后台不接受的项），必须用
 * 独立文件。同一台机器可以同时挂飞书和 Lark 两个品牌的 bot，顺序跑 setup 时
 * 共写一个路径会让后一次写出的清单覆盖前一次打印给用户的那份。
 */
export function scopeImportFileNameForBrand(brand: Brand): string {
  return brand === 'lark' ? 'lark-scopes.lark.json' : 'lark-scopes.json';
}

/**
 * 把手动导入清单写到 `configDir` 下按品牌命名的文件，返回写出的路径。
 * CLI setup 和 Dashboard 的「剩余步骤」都让用户去粘贴 `~/.botmux/<这个文件>`，
 * 两边共用这一个写法，写出的内容一致。
 */
export function writeScopeImportFile(brand: Brand, configDir: string): string {
  const destPath = join(configDir, scopeImportFileNameForBrand(brand));
  writeFileSync(destPath, `${JSON.stringify(importScopeManifestForBrand(brand), null, 2)}\n`);
  return destPath;
}

export function isValidLarkScopeSyntax(scope: string): boolean {
  return /^[a-z0-9_]+(:[a-z0-9_.-]+)+$/i.test(scope) || scope === 'offline_access';
}

/** Whether `scope` is a real Lark user scope. An empty catalog accepts
 *  everything, so a packaging problem cannot lock people out of /login.
 *  When `options.allowUnknown` is true (or BOTMUX_ALLOW_UNKNOWN_SCOPES=1),
 *  syntactically valid Lark scopes are accepted as an escape hatch. */
export function isKnownLarkUserScope(
  scope: string,
  options?: { allowUnknown?: boolean },
): boolean {
  if (USER_SCOPES.size === 0) return true;
  if (USER_SCOPES.has(scope) || EXTRA_USER_SCOPES.has(scope)) return true;
  if (options?.allowUnknown || process.env.BOTMUX_ALLOW_UNKNOWN_SCOPES === '1') {
    return isValidLarkScopeSyntax(scope);
  }
  return false;
}
