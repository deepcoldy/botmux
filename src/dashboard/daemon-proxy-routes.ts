/**
 * 表驱动的「纯转发」路由：Dashboard 把 `/api/bots/:appId/<x>` 原样转给目标 bot 的
 * daemon IPC（`/api/bot-<x>` 等），再把上游 status 与文本原样回写。
 *
 * 只有**没有任何额外逻辑**的路由才进表：不查 owner、不做鉴权/校验、不改写 body、
 * 不改写响应。带额外逻辑的转发（如 quota-fallback 的本地兜底、sessions/schedules 的
 * owner 解析、roles 的矩阵快照失效）继续留在 dashboard.ts 里手写。
 *
 * 读 body 的方式在原实现之间本来就不一致（有无上限、空 body 的默认值、是否经 JSON
 * 解析），这里用 {@link ProxyBody} 的字段逐个表达，**不统一行为**。
 *
 * 顺序约束：表按「先匹配先处理」逐条检查；调用点必须放在原来那批手写块所在的位置。
 * 表内各条的 path 两两互斥（同路径不同方法才会共享正则），所以表内顺序不影响结果。
 */
import { createHash } from 'node:crypto';
import { guardControlRequest, type ControlCsrfTokens } from './control-csrf.js';
import { localPeerRequestAllowed } from './local-peer.js';
import type { DashboardRequestIdentity } from './request-identity.js';
import { jsonRes } from './http.js';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { ASK_OPTION_LAYOUT_REQUEST_MAX_BYTES } from '../im/lark/ask-option-layout.js';
import { REPLY_STYLE_REQUEST_MAX_BYTES } from './reply-style.js';

export type ProxyMethod = 'GET' | 'PUT' | 'POST';

/** 请求 body 的读取与转发方式。 */
export type ProxyBody =
  /** 无 body，init 只带 method。`jsonHeader` 仅为复刻 session-group-tag-status 历史上
   *  GET 也带 content-type 头的写法，其余 GET 不带。 */
  | { kind: 'none'; jsonHeader?: true }
  /** 读成 utf8 文本后原样转发；空 body 回落为 `emptyAs`（默认 `'{}'`）。
   *  `cap` 存在时边读边数字节，超限立刻 413 `{ ok:false, error: cap.error }`（不回落、不转发）。 */
  | { kind: 'raw'; emptyAs?: string; cap?: { maxBytes: number; error: string } }
  /** 经 `readJsonBody(req, maxBytes)` 校验后 `JSON.stringify` 再转发；
   *  超限 413 `body_too_large`，其余解析失败 400 `bad_json`。 */
  | { kind: 'json'; maxBytes: number };

export interface ProxyRoute {
  method: ProxyMethod;
  /** Read-only native-help work must stop when the browser disconnects. */
  cancelOnDisconnect?: true;
  /** Host execution, sandbox, env, or credential-boundary route: local host owner (`legacyAuthed`) only. */
  legacyOwnerOnly?: true;
  /** 匹配 `url.pathname`；第 1 个捕获组恒为目标 bot 的 larkAppId（URL 编码态）。 */
  path: RegExp;
  /** 上游 daemon IPC 路径；函数形态用于改写路径段或透传 query。 */
  upstream: string | ((match: RegExpMatchArray, url: URL) => string);
  body: ProxyBody;
  /** 原手写块里 `decodeURIComponent(appId)` 的时机。仅在 appId 含非法 `%` 序列（抛 URIError）
   *  时可观测，这里按路由逐字复刻，不统一：
   *  - 缺省：method 与 path 都命中后、读 body 之前（绝大多数路由）；
   *  - `'after-body'`：读完 body 之后（oncall-group、chat-feedback、sandbox-network-policy）；
   *  - `'on-path-match'`：path 命中即解码、先于 method 判定（原先多方法共享一个正则的块：
   *    blocked-users、session-group-tag-*），方法不符的请求也会因此抛 URIError。 */
  decodeAppId?: 'after-body' | 'on-path-match';
}

export interface DaemonProxyDeps {
  proxyToDaemon(larkAppId: string, daemonPath: string, init: RequestInit): Promise<Response>;
  readJsonBody(req: IncomingMessage, maxBytes?: number): Promise<unknown>;
  /** `readJsonBody` 因超限抛出的错误（映射 413），其余错误一律 400。 */
  isBodyTooLarge(err: unknown): boolean;
  /** True only for the local host owner (`legacyAuthed`). Fail-closed for `legacyOwnerOnly` routes. */
  isLegacyOwner?: boolean;
}

const JSON_HEADERS = { 'content-type': 'application/json' } as const;

/** 默认：无上限读取，空 body → `'{}'`。 */
const RAW: ProxyBody = { kind: 'raw' };
const NO_BODY: ProxyBody = { kind: 'none' };

const botPath = (segment: string): RegExp => new RegExp(`^/api/bots/([^/]+)/${segment}$`);

/** `PUT /api/bots/:appId/<segment>` → `PUT /api/bot-<segment>`，body 原样转发。 */
const putBotConfig = (segment: string, body: ProxyBody = RAW): ProxyRoute => ({
  method: 'PUT',
  path: botPath(segment),
  upstream: `/api/bot-${segment}`,
  body,
});

export const BOT_PROXY_ROUTES: readonly ProxyRoute[] = [
  // working-dir-mode：`{ mode: 'off'|'default'|'oncall', workingDir }`，三选一互斥的默认目录模式；
  // 另透传可选的 autoWorktree* / trace* / topicStartConfirm（缺省保持原值）。
  putBotConfig('working-dir-mode'),
  // agent：整路由仅限本机 owner；body 可含 wrapperCli / cliRuntime 等宿主执行形状。
  { ...putBotConfig('agent'), legacyOwnerOnly: true },
  { method: 'GET', path: botPath('codex-profiles'), upstream: '/api/bot-codex-profiles', body: NO_BODY },
  // skills：`{ action:'attach'|'detach', name }` 或 `{ action:'set', policy|null }`。
  putBotConfig('skills'),
  // brand-label：`{ brandLabel: string | null }`（'' = 关，null = 默认）。
  putBotConfig('brand-label'),
  // reply-style：稀疏回复卡样式覆盖；校验、原子落盘 bots.json 与内存热更新都在 daemon。
  putBotConfig('reply-style', { kind: 'json', maxBytes: REPLY_STYLE_REQUEST_MAX_BYTES }),
  // ask-option-layout：per-bot ask 选项布局；ask 卡在 daemon 进程渲染，下一张卡生效。
  putBotConfig('ask-option-layout', { kind: 'json', maxBytes: ASK_OPTION_LAYOUT_REQUEST_MAX_BYTES }),
  // startup-commands：`{ startupCommands: string }`（逗号/换行分隔，'' = 清除）。
  putBotConfig('startup-commands'),
  // custom-passthrough：`{ customPassthroughCommands: string }`（逗号/换行或“空格+/”分隔，名字内空格归一为连字符，'' = 清除）。
  putBotConfig('custom-passthrough'),
  // disabled-passthrough：`{ disabledPassthroughCommands: string }`（逗号/换行或“空格+/”分隔，'' = 清除）。
  putBotConfig('disabled-passthrough'),
  // cantalk-daemon-commands：`{ canTalkDaemonCommands: string }`（逗号/空格分隔，'' = 清除）。
  putBotConfig('cantalk-daemon-commands'),
  // bare-rename-passthrough：`{ bareRenamePassthrough: boolean }`（裸 /rename 交给 CLI 自己起名）。
  putBotConfig('bare-rename-passthrough'),
  // launch-shell：`{ launchShell: string }`（shell 名或绝对路径；'' = 清除，回 $SHELL）。
  { ...putBotConfig('launch-shell'), legacyOwnerOnly: true },
  { ...putBotConfig('oncall-group'), decodeAppId: 'after-body' },
  { method: 'GET', path: botPath('oncall-target'), upstream: '/api/bot-oncall-target', body: NO_BODY },
  putBotConfig('oncall-target', { kind: 'json', maxBytes: 16 * 1024 }),
  { method: 'POST', path: botPath('oncall-target/choices'), upstream: '/api/bot-oncall-target/choices', body: { kind: 'json', maxBytes: 1024 } },
  { method: 'POST', path: botPath('oncall-target/check'), upstream: '/api/bot-oncall-target/check', body: { kind: 'json', maxBytes: 1024 } },
  // steward：`{ steward: {...} | null }`（管家开关、管家群、提示词追加/替换）。
  putBotConfig('steward', { kind: 'json', maxBytes: 64 * 1024 }),
  // task-routing：`{ taskRouting: {...} | null }`（参与开关及画像配置）。
  putBotConfig('task-routing', { kind: 'json', maxBytes: 64 * 1024 }),
  // super-agent：`{ superAgent: {...} | null }`（全局单入口路由与子线程订阅配置）。
  putBotConfig('super-agent', { kind: 'json', maxBytes: 64 * 1024 }),
  // Both rule lists can contain 50 patterns of 200 characters plus per-rule JSON and excluded IDs.
  putBotConfig('owner-group-follow', { kind: 'json', maxBytes: 256 * 1024 }),
  // actor-owner-bindings：完整替换 target Bot 的 source Bot 双 ID → Owner 凭据策略。
  { ...putBotConfig('actor-owner-bindings'), legacyOwnerOnly: true },
  putBotConfig('feedback'),
  {
    method: 'PUT',
    path: /^\/api\/bots\/([^/]+)\/chats\/([^/]+)\/feedback$/,
    upstream: m => `/api/chat-feedback/${encodeURIComponent(decodeURIComponent(m[2]))}`,
    body: RAW,
    decodeAppId: 'after-body',
  },
  {
    method: 'GET',
    path: botPath('feedback/effective'),
    upstream: (_m, url) => `/api/feedback-effective${url.search}`,
    body: NO_BODY,
  },
  // env：`{ env: string }`（原始 JSON 文本，'' = 清除）。
  { ...putBotConfig('env'), legacyOwnerOnly: true },
  { ...putBotConfig('env-policy'), legacyOwnerOnly: true },
  { ...putBotConfig('codex-auth-sync'), legacyOwnerOnly: true },
  // archive-codex：`{ archiveCodex: true | false | null }`（null = 继承全局 sessionCleanup.archiveCodex）。
  putBotConfig('archive-codex'),
  // codex-config：独立 CODEX_HOME 的 config.toml 路径信息；resync 先备份再从宿主覆盖。
  { method: 'GET', path: botPath('codex-config'), upstream: '/api/bot-codex-config', body: NO_BODY },
  { method: 'POST', path: botPath('codex-config/resync'), upstream: '/api/bot-codex-config/resync', body: RAW, legacyOwnerOnly: true },
  // Trigger-user CLI auth：整路由含隐藏 credentialSource / allowBotActorOwner 等凭据策略。
  { ...putBotConfig('trigger-user-auth'), legacyOwnerOnly: true },
  {method: 'POST', path: botPath('bytedcli-command-discovery'), upstream: '/api/bot-bytedcli-command-discovery', body: {kind: 'json', maxBytes: 1024}, cancelOnDisconnect: true},
  { ...putBotConfig('lark-tool-binding'), legacyOwnerOnly: true },
  // lark-user-owner-fallback：`{ enabled: boolean }`（没有发起人时 --as user 用主人的飞书身份）。
  { ...putBotConfig('lark-user-owner-fallback'), legacyOwnerOnly: true },
  // session-key-proof：`{ enabled: boolean }`（默认关；开启后同 UID 即同一信任域）。
  { ...putBotConfig('session-key-proof'), legacyOwnerOnly: true },
  putBotConfig('lark-bot-document-delivery', { kind: 'json', maxBytes: 1024 }),
  putBotConfig('auto-avoid-approval'),
  putBotConfig('doc-comment-edit-policy'),
  putBotConfig('doc-comment-notify-owner'),
  {
    method: 'GET',
    path: botPath('trigger-user-auth-status'),
    // `?openId=` 要原样到达 daemon，否则按人查询会在 dashboard 这一跳被丢掉，
    // 集成方拿到的仍是聚合人数。没有 query 时 search 为空，路径与以前一致。
    upstream: (_m, url) => `/api/bot-trigger-user-auth-status${url.search}`,
    body: NO_BODY,
  },
  // riff：`{ riff: string }`（原始 JSON 文本，'' = 清除）。
  { ...putBotConfig('riff'), legacyOwnerOnly: true },
  // herdr：`{ herdr: string }`（原始 JSON 文本，'' = 清除）。
  putBotConfig('herdr'),
  // sandbox-network-policy：与其它 PUT 不同，空 body 不回落为 '{}'，原样转发空串。
  {
    ...putBotConfig('sandbox-network-policy', { kind: 'raw', emptyAs: '' }),
    decodeAppId: 'after-body',
    legacyOwnerOnly: true,
  },
  // sandbox-paths：`{ readWrite?: string[]; readOnly?: string[]; deny?: string[] }`。
  { ...putBotConfig('sandbox-paths'), legacyOwnerOnly: true },
  // sandbox：`{ enabled: boolean }`。
  { ...putBotConfig('sandbox'), legacyOwnerOnly: true },
  // guest-tool-policy：统一访客三档与六类只读能力，含放宽风险确认。
  { ...putBotConfig('guest-tool-policy'), legacyOwnerOnly: true },
  // read-isolation：`{ enabled: boolean }`。
  { ...putBotConfig('read-isolation'), legacyOwnerOnly: true },
  // backend-type：`{ backendType: 'tmux'|'hc'|'herdr'|'zellij'|'zmx'|'' }`（''/'auto' 清除覆盖）。
  putBotConfig('backend-type'),
  putBotConfig('hc-herdr-tabs'),
  // card-prefs：任意子集的 per-bot 行为布尔 / prompt 字符串。
  putBotConfig('card-prefs'),
  // A price override also affects ledger and budget calculations.
  { ...putBotConfig('model-price'), legacyOwnerOnly: true },
  { method: 'POST', path: botPath('mermaid-check'), upstream: '/api/bot-mermaid-check', body: NO_BODY },
  // quota-fallback-chain：`{ enabled, kinds, steps: [{ cliId, model? }] }`，同 Bot 额度耗尽切换 CLI / 模型。
  putBotConfig('quota-fallback-chain', { kind: 'json', maxBytes: 16 * 1024 }),
  // substitute-mode：`{ enabled, targets, disclosure }`。
  putBotConfig('substitute-mode'),
  // substitute-targets/resolve：只预览解析单个 target、不落盘，供 dashboard 自动补全。
  {
    method: 'POST',
    path: botPath('substitute-targets/resolve'),
    upstream: '/api/bot-substitute-targets/resolve',
    body: RAW,
  },
  // summary-range：`{ limit, sinceHours }`，更新显式 /summary 的范围。
  putBotConfig('summary-range'),
  // 会话群标签授权（Dashboard 一站式）：state 必须驻留在生成链接的进程内，故代理到对应 bot 的 daemon。
  // status 的 GET 历史上带 content-type 头（其余 GET 不带），用 jsonHeader 原样保留。
  {
    method: 'GET',
    path: botPath('session-group-tag-status'),
    upstream: '/api/session-group-tag-status',
    body: { kind: 'none', jsonHeader: true },
    decodeAppId: 'on-path-match',
  },
  {
    method: 'POST',
    path: botPath('session-group-tag-auth'),
    upstream: '/api/session-group-tag-auth',
    body: RAW,
    decodeAppId: 'on-path-match',
  },
  {
    method: 'PUT',
    path: botPath('session-group-tag-config'),
    upstream: '/api/session-group-tag-config',
    body: RAW,
    decodeAppId: 'on-path-match',
  },
  {
    method: 'GET', path: botPath('entry-agent-stats'),
    upstream: '/api/entry-agent-stats', body: { kind: 'none' },
  },
  {
    method: 'GET', path: botPath('feishu-mention-agent'),
    upstream: '/api/feishu-mention-agent', body: { kind: 'none' },
  },
  {
    method: 'PUT', path: botPath('feishu-mention-agent'),
    upstream: '/api/feishu-mention-agent', body: RAW,
  },
  {
    method: 'GET', path: botPath('session-group-naming-config'),
    upstream: '/api/session-group-naming-config', body: { kind: 'none' },
  },
  {
    method: 'PUT', path: botPath('session-group-naming-config'),
    upstream: '/api/session-group-naming-config', body: RAW,
  },
  // p2p-mode：`{ p2pMode: 'chat'|'thread'|'group' }`（其余值清回扁平连续 chat 默认）。
  putBotConfig('p2p-mode'),
  // pi-dm-reset：Pi 连续私聊受控 /new 重置开关，body `{ enabled: boolean }`。
  putBotConfig('pi-dm-reset'),
  // envelope-injection：只读兼容代理（hook 注入已默认开启，避免旧客户端/缓存分包 404）。
  putBotConfig('envelope-injection'),
  putBotConfig('prompt-injection'),
  // topic-unavailable-policy：per-bot 原话题不可用策略，沿用既有 config store。
  putBotConfig('topic-unavailable-policy'),
  // reply-delivery：`{ replyDelivery: 'transcript'|'send'|'' }`（最终回复投递方式）。
  putBotConfig('reply-delivery'),
  // skill-injection：`{ skillInjection: 'global'|'prompt'|'off'|'' }`（内置 skill 如何到达 global-skillsDir 的 CLI）。
  putBotConfig('skill-injection'),
  // grant-prefs：任意子集的 restrictGrantCommands / autoGrantRequestCards / p2pOpen /
  // grantRequestToOwnerDm / p2pDeniedReply / messageQuotaDefaultLimit / grantDefaultDurationMs /
  // trustSameOwnerBots / grantDelegateBots。
  putBotConfig('grant-prefs'),
  // rename：`{ name }`；daemon 先走开放平台自动化，失败回落为 botmux 侧显示名并带 `warning`。
  putBotConfig('rename'),
  // description：GET 取开放平台的多语言描述；PUT `{ descriptions: Record<lang, string> }` 重新发布。
  // 校验/发布/语言集语义全在 daemon，这里只转发并给 PUT body 设上限，防恶意客户端无限缓冲。
  {
    method: 'GET',
    path: botPath('description'),
    upstream: '/api/bot-description',
    body: NO_BODY,
  },
  // 描述很小（≤20 种语言 × ≤120 字符），超过 64KB 直接 413。
  putBotConfig('description', { kind: 'raw', cap: { maxBytes: 64 * 1024, error: 'body_too_large' } }),
  // avatar：`{ imageBase64: string }`（Web UI 已规整为 512×512 PNG 的 base64，远小于 4MB）。
  // daemon 走开放平台自动化（上传图标 + base_info + 发版），无本地兜底。
  putBotConfig('avatar', { kind: 'raw', cap: { maxBytes: 4_000_000, error: 'image_too_large' } }),
  // max-live-workers：`{ maxLiveWorkers: number | null }`（null = 回落内置默认 30）。
  putBotConfig('max-live-workers'),
  // no-progress-notify：`{ noProgressNotify: { enabled?, cliEnabled?, timeoutMs? } | null }`（null = App 开启/90s、CLI 关闭）。
  putBotConfig('no-progress-notify'),
  // execution-concurrency：执行准入的全局继承/本 Bot 覆盖；由 owning daemon 校验并热更新。
  putBotConfig('execution-concurrency'),
  // prompt-cache：`{ promptCache: { ttl?, keepalive? } | null }`（null = 删除本 bot 覆盖、回落全局）。
  putBotConfig('prompt-cache'),
  // provider-recovery：`{ providerRecovery: { enabled?, maxWaitMinutes? } | null }`（null = 删除本 bot 覆盖、回落全局）。
  putBotConfig('provider-recovery'),
  // bot-loop-breaker：`{ botLoopBreaker: { enabled?, limit? } | null }`（null = 删除本 bot 覆盖、回落全局）。
  putBotConfig('bot-loop-breaker'),
  // group-chat-policy：per-bot 普通群/话题群自由对话与无人智能体往返默认策略（null/{clear:true} 恢复系统默认）。
  putBotConfig('group-chat-policy', { kind: 'json', maxBytes: 4096 }),
  // idle-suspend-minutes：`{ idleSuspendMinutes: number | null }`（null = 关闭空闲 TTL）。
  putBotConfig('idle-suspend-minutes'),
  // session-owner-reminder：per-bot 周期性 owner 提醒策略；owning daemon 校验、落盘并热更新。
  putBotConfig('session-owner-reminder'),
  // Long-running native turns: independent first-reminder and repeat intervals.
  putBotConfig('long-task-reminder'),
  // sessionTag is deliberately Dashboard-only; the daemon validates commands.
  { ...putBotConfig('session-tag'), legacyOwnerOnly: true },
  // compiledWiki is deliberately Dashboard-only; the daemon validates host root boundaries.
  putBotConfig('compiled-wiki', { kind: 'json', maxBytes: 4096 }),
  // 成员授权 / 黑名单 / 整群授权：管理写路径，不在 PUBLIC_READ_PATHS，非 manager 已在
  // resolveDashboardRequestGate 被 deny401。
  {
    method: 'GET',
    path: botPath('blocked-users'),
    upstream: '/api/blocked-users',
    body: NO_BODY,
    decodeAppId: 'on-path-match',
  },
  {
    method: 'PUT',
    path: botPath('blocked-users'),
    upstream: '/api/blocked-users',
    body: RAW,
    decodeAppId: 'on-path-match',
  },
  {
    method: 'POST',
    path: botPath('grants/chat'),
    upstream: '/api/grants/chat',
    body: RAW,
  },
  {
    method: 'GET',
    path: botPath('grants/global'),
    upstream: '/api/grants/global',
    body: NO_BODY,
    decodeAppId: 'on-path-match',
  },
  {
    method: 'POST',
    path: botPath('grants/global'),
    upstream: '/api/grants/global',
    body: RAW,
    decodeAppId: 'on-path-match',
  },
  {
    method: 'PUT',
    path: botPath('chat-group-grant'),
    upstream: '/api/chat-group-grant',
    body: RAW,
  },
];

async function readRawBody(
  req: IncomingMessage,
  res: ServerResponse,
  body: Extract<ProxyBody, { kind: 'raw' }>,
): Promise<string | null> {
  const chunks: Buffer[] = [];
  if (body.cap) {
    let received = 0;
    for await (const c of req) {
      received += (c as Buffer).length;
      if (received > body.cap.maxBytes) {
        res.writeHead(413, JSON_HEADERS);
        res.end(JSON.stringify({ ok: false, error: body.cap.error }));
        return null;
      }
      chunks.push(c as Buffer);
    }
  } else {
    for await (const c of req) chunks.push(c as Buffer);
  }
  return Buffer.concat(chunks).toString('utf8') || (body.emptyAs ?? '{}');
}

/**
 * 在 `routes` 里找第一条 method + path 都匹配的路由并完成转发；命中返回 true
 * （响应已写完），未命中返回 false 且不消费 body，调用方继续往下匹配别的路由。
 */
export async function handleDaemonProxyRoute(
  routes: readonly ProxyRoute[],
  req: IncomingMessage,
  res: ServerResponse,
  url: URL,
  deps: DaemonProxyDeps,
): Promise<boolean> {
  for (const route of routes) {
    const methodMatches = req.method === route.method;
    if (!methodMatches && route.decodeAppId !== 'on-path-match') continue;
    const match = url.pathname.match(route.path);
    if (!match) continue;

    let appId = route.decodeAppId === 'after-body' ? '' : decodeURIComponent(match[1]);
    if (!methodMatches) continue;
    if (route.legacyOwnerOnly && deps.isLegacyOwner !== true) {
      jsonRes(res, 403, { ok: false, error: 'legacy_owner_required' });
      return true;
    }
    const body = route.body;

    let init: RequestInit;
    if (body.kind === 'none') {
      init = body.jsonHeader
        ? { method: route.method, headers: { ...JSON_HEADERS } }
        : { method: route.method };
    } else {
      let raw: string | null;
      if (body.kind === 'raw') {
        raw = await readRawBody(req, res, body);
        if (raw === null) return true;
      } else {
        try {
          raw = JSON.stringify(await deps.readJsonBody(req, body.maxBytes));
        } catch (err) {
          const status = deps.isBodyTooLarge(err) ? 413 : 400;
          res.writeHead(status, JSON_HEADERS);
          res.end(JSON.stringify({ ok: false, error: status === 413 ? 'body_too_large' : 'bad_json' }));
          return true;
        }
      }
      init = { method: route.method, headers: { ...JSON_HEADERS }, body: raw };
    }
    if (route.decodeAppId === 'after-body') appId = decodeURIComponent(match[1]);
    // 路径段改写放在读 body 之后：chat-feedback 的 chatId 解码原实现就在 body 读完后求值。
    const upstreamPath = typeof route.upstream === 'function' ? route.upstream(match, url) : route.upstream;

    if (route.cancelOnDisconnect) {
      const controller = new AbortController(), abort = () => controller.abort();
      const responseClosed = () => {if (!res.writableEnded) abort();};
      req.once('aborted', abort); res.once('close', responseClosed);
      if (req.aborted || res.destroyed) abort();
      try {
        if (controller.signal.aborted) return true;
        const upstream = await deps.proxyToDaemon(appId, upstreamPath, {...init, signal: controller.signal});
        const text = await upstream.text();
        if (!controller.signal.aborted) {res.writeHead(upstream.status, JSON_HEADERS); res.end(text);}
      } catch (error) {
        if (!controller.signal.aborted) throw error;
      } finally {req.off('aborted', abort); res.off('close', responseClosed);}
      return true;
    }

    const upstream = await deps.proxyToDaemon(appId, upstreamPath, init);
    res.writeHead(upstream.status, JSON_HEADERS);
    res.end(await upstream.text());
    return true;
  }
  return false;
}

/** Construct trusted identity headers from authenticated Dashboard state. */
export async function handleOncallImprovementProxy(
  req: IncomingMessage, res: ServerResponse, url: URL, deps: DaemonProxyDeps,
  identity: DashboardRequestIdentity | null, csrfTokens: ControlCsrfTokens,
  personalAppId?: string,
): Promise<boolean> {
  const match = /^\/api\/bots\/([^/]+)\/oncall-self-improvement(?:\/(traces|check|authorize|oauth-callback|run|approve|reject|rollback|pair|repair-permissions|playbook-skill|retry-result-delivery))?$/.exec(url.pathname);
  if (!match) return false;
  const action = match[2];
  const method = req.method ?? 'GET';
  if (action && action !== 'traces' ? method !== 'POST' : method !== 'GET' && method !== 'PUT') {
    jsonRes(res, 405, { ok: false, error: 'method_not_allowed' });
    return true;
  }
  if (!identity?.canManageHost) {
    jsonRes(res, 403, { ok: false, error: 'owner_required' });
    return true;
  }
  // Only self-improvement requires a paired browser or a Feishu principal.
  const traces = action === 'traces';
  const browserId = traces ? undefined : req.headers['x-botmux-oncall-browser'];
  const proof = identity.kind === 'legacy-dashboard' && typeof browserId === 'string' && /^[a-f0-9]{32}$/i.test(browserId)
    ? createHash('sha256').update(JSON.stringify([identity.authSessionId, browserId])).digest('hex') : undefined;
  const principal = traces ? undefined : identity.principalUnionId;
  if (!traces && !principal && !proof) {
    jsonRes(res, 403, { ok: false, error: 'owner_required' });
    return true;
  }
  let appId: string;
  try { appId = decodeURIComponent(match[1]!); }
  catch {
    jsonRes(res, 400, { ok: false, error: 'invalid_app_id' });
    return true;
  }
  // Personal deployments explicitly trust the management cookie for one bot.
  // Exclude interface addresses, platform tunnels and forwarded connections.
  const personal = proof && personalAppId === appId && !principal
    && localPeerRequestAllowed(true, req.socket.remoteAddress, req.headers.host, () => new Set())
    && !Object.keys(req.headers).some(name => /^(forwarded$|x-forwarded-|x-real-ip$|x-botmux-role$)/.test(name));
  let body: string | undefined;
  if (method !== 'GET') {
    const guard = guardControlRequest({ headers: req.headers, authSessionId: identity.authSessionId, tokens: csrfTokens });
    if (!guard.ok) {
      // An open local dashboard can outlive the in-memory token table. Only a
      // same-origin, authorized manager may renew. Never forward this request.
      const renew = (personal || traces) && guard.error === 'control_csrf_invalid' && req.headers['x-botmux-csrf'];
      res.setHeader('cache-control', 'no-store');
      jsonRes(res, guard.status, { ok: false, error: guard.error,
        ...(renew ? { renewedCsrf: csrfTokens.mint(identity.authSessionId) } : {}) });
      return true;
    }
    try { body = JSON.stringify(await deps.readJsonBody(req, 24 * 1024)); }
    catch (error) {
      jsonRes(res, deps.isBodyTooLarge(error) ? 413 : 400, { ok: false, error: deps.isBodyTooLarge(error) ? 'body_too_large' : 'bad_json' });
      return true;
    }
  }
  const before = method === 'GET' ? url.searchParams.get('before') : null;
  let query = before && /^[0-9a-f-]{36}$/i.test(before) ? `?before=${encodeURIComponent(before)}` : '';
  if (action === 'traces') {
    query = '';
    if (method === 'GET' && url.searchParams.get('prompts') === '1' && !url.searchParams.has('session')) {
      query = '?prompts=1';
    } else if (method === 'GET' && url.searchParams.has('session')) {
      const session = url.searchParams.get('session')!;
      if (!/^[a-z0-9_-]{1,128}$/i.test(session)) {
        jsonRes(res, 400, { ok: false, error: 'invalid_trace' });
        return true;
      }
      query = '?' + new URLSearchParams({ session });
    }
  }
  const response = await deps.proxyToDaemon(appId, '/api/oncall-self-improvement' + (action ? `/${action}` : '') + query, {
    method, body, headers: { 'content-type': 'application/json', ...(principal ? { 'x-botmux-oncall-owner-union': principal } : {}),
      ...(proof ? { 'x-botmux-oncall-browser-proof': proof } : {}),
      ...(personal ? { 'x-botmux-oncall-personal-app': appId } : {}),
      ...(traces ? { 'x-botmux-oncall-trace-app': appId } : {}) },
  });
  res.writeHead(response.status, { 'content-type': 'application/json', 'cache-control': 'no-store' });
  res.end(await response.text());
  return true;
}
