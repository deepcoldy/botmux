import { setTimeout as delay } from 'node:timers/promises';
import type { AppAddons } from '@larksuiteoapi/node-sdk';
import { larkHosts, normalizeBrand } from '../im/lark/lark-runtime-hosts.js';
import { assertClientAssertionCustomBaseSupported } from '../im/lark/open-api-base-url.js';
import {
  createLarkRequestExecutor,
  type LarkJsonRequest,
  type LarkRequestTransportOptions,
} from '../im/lark/hosted/request-executor.js';
import type { LarkClientAssertionConfig } from '../im/lark/client-assertion.js';
import {
  BOT_BASELINE_APP_EVENTS,
  BOT_BASELINE_CALLBACKS,
  BOT_CRITICAL_APP_EVENTS,
  BOT_OPTIONAL_APP_EVENTS,
  VC_MEETING_APP_EVENTS,
  VC_MEETING_USER_EVENTS,
  collectBotmuxRedirectUrls,
  readDefaultScopeManifest,
  type OpenPlatformAutomationOptions,
  type OpenPlatformAutomationResult,
  type ScopeManifest,
} from './open-platform-automation.js';
import type { RegisterAppOk, RegisterAppOptions } from './register-app.js';
import { LARK_UNSUPPORTED_IMPORT_SCOPES } from '../utils/lark-scope-catalog.js';

type ScopeBuckets = { tenant: string[]; user: string[] };
type ScopeGrant = { scope_name?: string; scope_type?: string; grant_status?: number };
type RegistrationIdentity = Pick<RegisterAppOk, 'appId' | 'appSecret' | 'brand'>
  & { openApiBaseUrl?: string; clientAssertion?: LarkClientAssertionConfig }
  & LarkRequestTransportOptions;

// 与 requestJson 的裸 fetch 期限一致：assertion token 获取（provider 子进程 +
// SDK 交换）也必须被同一个调用方 deadline 包住，不能只靠 provider 自身超时。
const REGISTRATION_TOKEN_TIMEOUT_MS = 8_000;

// 已在 PersonalAgent 确认页验证无法授予。清单已有细分 base:*；旧总权限仅保留给手动导入。
const WEB_ONLY_SCOPES = new Set(['bitable:app']);

export function registrationScopeBuckets(manifest: ScopeManifest = readDefaultScopeManifest()): ScopeBuckets {
  return {
    tenant: [...new Set(manifest.scopes?.tenant)].filter(name => !WEB_ONLY_SCOPES.has(name)),
    user: [...new Set(manifest.scopes?.user)].filter(name => !WEB_ONLY_SCOPES.has(name)),
  };
}

export function createRegistrationOptions(name = '{user} 的 botmux', manifest?: ScopeManifest): Pick<RegisterAppOptions, 'addons' | 'appPreset'> {
  return {
    appPreset: { name, desc: '通过飞书使用 botmux 连接本机 AI Agent' },
    addons: {
      preset: false,
      scopes: registrationScopeBuckets(manifest),
      events: { items: { tenant: [...BOT_BASELINE_APP_EVENTS, ...BOT_OPTIONAL_APP_EVENTS, ...VC_MEETING_APP_EVENTS], user: [...VC_MEETING_USER_EVENTS] } },
      callbacks: { items: [...BOT_BASELINE_CALLBACKS] },
    },
  };
}

export function diffScopeBuckets(wanted: ScopeBuckets, granted: ScopeBuckets): ScopeBuckets {
  const tenant = new Set(granted.tenant);
  const user = new Set(granted.user);
  return { tenant: wanted.tenant.filter(name => !tenant.has(name)), user: wanted.user.filter(name => !user.has(name)) };
}

export function scopeBucketCount(scopes: ScopeBuckets): number {
  return scopes.tenant.length + scopes.user.length;
}

export function describeMissingScopes(scopes: ScopeBuckets): string {
  return [scopes.tenant.length && `tenant: ${scopes.tenant.join(', ')}`,
    scopes.user.length && `user: ${scopes.user.join(', ')}`].filter(Boolean).join(' / ');
}

export function compareScopeGrants(wanted: ScopeBuckets, rows: ScopeGrant[]) {
  const granted: ScopeBuckets = { tenant: [], user: [] };
  for (const row of rows) {
    if (row?.grant_status !== 1 || typeof row.scope_name !== 'string') continue;
    if (row.scope_type === 'tenant' || row.scope_type === 'user') granted[row.scope_type].push(row.scope_name);
  }
  const missing = diffScopeBuckets(wanted, granted);
  const missingCount = scopeBucketCount(missing);
  return { missing, granted, grantedCount: scopeBucketCount(wanted) - missingCount };
}

type RegistrationExecutor = ReturnType<typeof createLarkRequestExecutor>;

function registrationExecutor(identity: RegistrationIdentity): RegistrationExecutor {
  return createLarkRequestExecutor({
    appId: identity.appId,
    appSecret: identity.appSecret,
    brand: normalizeBrand(identity.brand),
    openApiBaseUrl: identity.openApiBaseUrl,
    clientAssertion: identity.clientAssertion,
    larkTransport: identity.larkTransport,
    hostedTransport: identity.hostedTransport,
  });
}

async function requestJson<T>(executor: RegistrationExecutor, request: LarkJsonRequest): Promise<T | undefined> {
  try {
    return await executor.requestJson<T>({
      ...request,
      timeoutMs: REGISTRATION_TOKEN_TIMEOUT_MS,
      redirect: 'error',
    });
  } catch {
    return undefined;
  }
}

async function registrationReady(executor: RegistrationExecutor, hosted: boolean): Promise<boolean> {
  try {
    if (hosted) {
      const profile = await requestJson<{ code?: number }>(executor, { path: '/open-apis/bot/v3/info/' });
      return profile?.code === 0;
    }
    return (await executor.prepare({
      timeoutMs: REGISTRATION_TOKEN_TIMEOUT_MS,
      redirect: 'error',
    })).ok;
  } catch {
    return false;
  }
}

async function readGrants(executor: RegistrationExecutor, wanted: ScopeBuckets) {
  const result = await requestJson<{ code?: number; data?: { scopes?: ScopeGrant[] } }>(executor, {
    path: '/open-apis/application/v6/scopes',
  });
  if (result?.code === 0 && Array.isArray(result.data?.scopes)) {
    return { grants: compareScopeGrants(wanted, result.data.scopes), denied: false };
  }
  return { denied: result?.code === 99991672 };
}

export async function readRegistrationScopes(identity: RegistrationIdentity, wanted: ScopeBuckets) {
  // 组合边界提前呈现明确错误：clientAssertion + 非官方有效域（含 env/用户/平台
  // 层）当前不支持（oauthBaseUrl/aud 未适配，跟进 #4595）。必须在
  // registrationToken 的 token 失败 catch 之外抛出，不能被吞成 undefined。
  const effectiveOpenApi = larkHosts(normalizeBrand(identity.brand), identity.openApiBaseUrl).openApi;
  assertClientAssertionCustomBaseSupported({
    clientAssertionActive: identity.larkTransport?.mode !== 'hosted' && !!identity.clientAssertion,
    openApiBaseUrl: effectiveOpenApi,
    hasOauthBaseUrl: Boolean(identity.clientAssertion?.oauthBaseUrl),
  });
  const executor = registrationExecutor(identity);
  const ready = await registrationReady(executor, identity.larkTransport?.mode === 'hosted');
  return ready ? (await readGrants(executor, wanted)).grants : undefined;
}

/** 只在完整创建清单上判断灰度。增量修复无结果时也可能是单项不可授予。 */
export function classifyCreationGrants(wanted: ScopeBuckets, readback: ReturnType<typeof compareScopeGrants>) {
  if (scopeBucketCount(readback.missing) === 0) return 'complete';
  // 默认模板本身会给少量 tenant scope。按 tenant 桶检测，避免把 user 桶的租户限制误判为灰度。
  const tenantGranted = wanted.tenant.length - readback.missing.tenant.length;
  return tenantGranted <= Math.floor(wanted.tenant.length / 10) ? 'likely_ignored' : 'partial';
}

interface AppInfo {
  online_version_id?: string;
  redirect_urls?: string[];
  security?: { redirect_urls?: string[] };
  event?: { subscription_type?: string; subscribed_events?: string[] };
  callback?: { callback_type?: string; subscribed_callbacks?: string[] };
  callback_info?: { callback_type?: string; subscribed_callbacks?: string[] };
}

async function readAppInfo(executor: RegistrationExecutor, appId: string): Promise<AppInfo | undefined> {
  const result = await requestJson<{ code?: number; data?: { app?: AppInfo } }>(executor, {
    path: `/open-apis/application/v6/applications/${encodeURIComponent(appId)}`,
    params: { lang: 'zh_cn' },
  });
  return result?.code === 0 ? result.data?.app : undefined;
}

/** 事件字段给出的确定性证据：接收方式为长连接且关键事件（im.message.receive_v1）已订阅。 */
function hasVerifiedEventSubscriptions(app: AppInfo | undefined): boolean {
  return app?.event?.subscription_type === 'websocket'
    && BOT_CRITICAL_APP_EVENTS.every(name => app.event?.subscribed_events?.includes(name));
}

function hasLiveSubscriptions(app: AppInfo | undefined, eventsUnreadable = false): boolean {
  const callback = app?.callback_info ?? app?.callback;
  return Boolean(app?.online_version_id
    && (eventsUnreadable || hasVerifiedEventSubscriptions(app))
    && callback?.callback_type === 'websocket'
    && BOT_BASELINE_CALLBACKS.every(name => callback.subscribed_callbacks?.includes(name)));
}

function missingRedirects(app: AppInfo | undefined, wanted: string[]): string[] {
  const actual = new Set(app?.security?.redirect_urls ?? app?.redirect_urls);
  return wanted.filter(url => !actual.has(url));
}

type WebAutomation = (options: OpenPlatformAutomationOptions) => Promise<OpenPlatformAutomationResult>;

/**
 * 注册后回读缺失里值得提示用户的部分。Lark 国际版后台没有 {@link LARK_UNSUPPORTED_IMPORT_SCOPES}
 * 里的权限，扫码注册时会被静默丢弃；照样提示只会让用户去开不存在的权限。
 * 只过滤回读缺失提示；分类、重读和网页补配仍按完整注册清单判断。
 */
function reportableMissingScopes(missing: ScopeBuckets, brand: RegistrationIdentity['brand']): ScopeBuckets {
  if (brand !== 'lark') return missing;
  const keep = (bucket: 'tenant' | 'user') => {
    const absent = new Set(LARK_UNSUPPORTED_IMPORT_SCOPES[bucket]);
    return missing[bucket].filter(name => !absent.has(name));
  };
  return { tenant: keep('tenant'), user: keep('user') };
}

/** 优先用线上回读确认注册页已生效。回读不足时按实际缺口补配置。 */
export async function completeRegisteredApp(
  identity: RegistrationIdentity,
  addons: AppAddons,
  web: WebAutomation,
  options: Pick<OpenPlatformAutomationOptions, 'onQrCode' | 'onStatus' | 'disableQrLogin' | 'sessionFilePath' | 'disableBytedcliFallback' | 'autoAvoidApproval' | 'excludeScopes' | 'signal'> = {},
): Promise<OpenPlatformAutomationResult> {
  if (options.signal?.aborted) {
    return { ok: false, reason: 'aborted', message: '用户已取消操作', redirectConfigured: false };
  }
  const wanted = { tenant: addons.scopes?.tenant ?? [], user: addons.scopes?.user ?? [] };
  const executor = registrationExecutor(identity);
  const ready = await registrationReady(executor, identity.larkTransport?.mode === 'hosted');
  if (options.signal?.aborted) {
    return { ok: false, reason: 'aborted', message: '用户已取消操作', redirectConfigured: false };
  }
  const { appId, brand } = identity;
  let scopeRead = ready ? await readGrants(executor, wanted) : undefined;
  if (ready && (scopeRead?.denied || (scopeRead?.grants && classifyCreationGrants(wanted, scopeRead.grants) === 'likely_ignored'))) {
    // 刚确认时授权可能仍在传播。再读一次后才决定是否进入网页补配。
    try {
      await delay(2_000, undefined, options.signal ? { signal: options.signal } : undefined);
    } catch {
      if (options.signal?.aborted) {
        return { ok: false, reason: 'aborted', message: '用户已取消操作', redirectConfigured: false };
      }
    }
    scopeRead = await readGrants(executor, wanted);
  }
  if (options.signal?.aborted) {
    return { ok: false, reason: 'aborted', message: '用户已取消操作', redirectConfigured: false };
  }
  const readback = scopeRead?.grants;
  const status = readback ? classifyCreationGrants(wanted, readback) : 'unverified';
  const reportable = readback && reportableMissingScopes(readback.missing, brand);
  const warning = status === 'complete' || (reportable && scopeBucketCount(reportable) === 0) ? undefined
    : reportable ? `注册权限回读缺失 ${scopeBucketCount(reportable)} 项（${describeMissingScopes(reportable)}）`
    : '无法回读应用授权状态，请到开放平台确认权限';
  const needsScopeFallback = status === 'likely_ignored' || scopeRead?.denied === true;
  await options.onStatus?.(status === 'likely_ignored'
    ? '注册后只查到极少数清单权限，当前租户可能未开启 addons 灰度。'
    : warning ?? `已回读确认 ${readback?.grantedCount} 项权限`);

  let app = ready ? await readAppInfo(executor, appId) : undefined;
  // PATCH 后会用第二次回读整体替换 app；保留首次回读，两次的事件证据要合并判断，
  // 不能让后一次的字段缺失覆盖前一次已经读到的具体负面证据。
  const firstReadApp = app;
  const redirectUrls = collectBotmuxRedirectUrls();
  const urls = missingRedirects(app, redirectUrls);
  const needsSocketMode = app?.event?.subscription_type !== 'websocket'
    || (app?.callback_info ?? app?.callback)?.callback_type !== 'websocket';
  if (ready && (urls.length > 0 || needsSocketMode)) {
    const patch = (data: object) => requestJson<{ code?: number }>(executor, {
      method: 'PATCH',
      path: `/open-apis/application/v7/applications/${encodeURIComponent(appId)}/config`,
      data,
    });
    // 分开提交，确保其中一项被租户拒绝时另一项仍可生效。redirect 用增量 add。
    if (urls.length > 0) await patch({ security: { add: { redirect_urls: urls } } });
    if (needsSocketMode) {
      await patch({ event: { subscription_type: 'websocket' }, callback: { callback_type: 'websocket' } });
    }
    app = await readAppInfo(executor, appId) ?? app;
  }

  let redirectConfigured = missingRedirects(app, redirectUrls).length === 0;
  if (brand === 'feishu' && (needsScopeFallback || !hasLiveSubscriptions(app))) {
    await options.onStatus?.('将用网页补配当前应用。');
    const fallback = await web({
      ...options, appId, brand,
      scopeManifest: { scopes: needsScopeFallback ? readback?.missing ?? wanted : { tenant: [], user: [] } },
      // 保留已发布版本，旧网页路径只有补配有变化时才发版。
      appJustCreated: !app?.online_version_id,
      allowBlindRedirectWrite: false,
      redirectAlreadyConfigured: redirectConfigured,
    });
    const finalReadback = needsScopeFallback ? await readRegistrationScopes(identity, wanted) : readback;
    const scopeWarning = finalReadback
      ? scopeBucketCount(finalReadback.missing) > 0
        ? `授权回读仍缺失 ${scopeBucketCount(finalReadback.missing)} 项（${describeMissingScopes(finalReadback.missing)}）`
        : undefined
      : '网页补配后未能回读授权状态';
    const redirect = redirectConfigured
      ? { redirectConfigured: true, redirectWarning: undefined }
      : { redirectConfigured: fallback.redirectConfigured, redirectWarning: fallback.redirectWarning };
    if (!fallback.ok) {
      return { ...fallback, ...redirect, message: [fallback.message, scopeWarning].filter(Boolean).join('。') };
    }
    return {
      ...fallback,
      redirectConfigured: redirect.redirectConfigured === true,
      redirectWarning: redirect.redirectWarning,
      scopeCount: finalReadback?.grantedCount ?? 0,
      scopeWarning: [fallback.scopeWarning, scopeWarning].filter(Boolean).join('。') || undefined,
    };
  }

  // Lark 国际版的应用信息接口通常只返回 callback_info、不返回 event 字段（真机回读），
  // 事件订阅无法从这里确认；按「缺失」处理会把已订阅好的应用误判成需要手动配置。
  // 但 PATCH 前后可能有两次回读：只要任一次回读带过具体的事件负面证据（event 字段
  // 存在但模式不是长连接，或缺 im.message.receive_v1），就不能被后一次「无 event」
  // 响应覆盖成「不可回读」而放行——自己的修复又失败时必须 fail-closed。
  const larkEventContradiction = brand === 'lark'
    && [firstReadApp, app].some(candidate => candidate?.event !== undefined && !hasVerifiedEventSubscriptions(candidate));
  const larkEventsUnreadable = brand === 'lark'
    && !!app
    && app.event === undefined
    && !larkEventContradiction;
  if (needsScopeFallback || !hasLiveSubscriptions(app, larkEventsUnreadable)) {
    return {
      ok: false,
      reason: brand === 'lark' ? 'unsupported_brand' : 'event_verification_failed',
      message: [warning, '未能确认线上长连接事件和卡片回调，请在开放平台检查'].filter(Boolean).join('。'),
      redirectConfigured,
    };
  }
  if (brand === 'feishu' && !redirectConfigured) {
    // 完整补配使用任务会话。仅补 redirect 时只读取本机现有缓存，不发起登录。
    const redirect = await web({ ...options, sessionFilePath: undefined, appId, brand, redirectOnly: true, disableQrLogin: true });
    redirectConfigured = redirect.redirectConfigured === true;
  }
  // 事件清单以「最近一次给出具体 event 清单的回读」为准：优先 PATCH 后的最终
  // 回读；最终响应没有 event 清单时，保留 PATCH 前首次回读的清单。两次回读形状
  // 不一致（一次有确定清单、另一次只有 callback_info）时，不能把已读到的缺失项
  // 抹成空；只有两次都拿不到 event 字段（真机 Lark 形态）才按「事件不可回读」处理。
  const concreteEventNames = app?.event?.subscribed_events ?? firstReadApp?.event?.subscribed_events;
  const eventReadUnreadable = concreteEventNames === undefined;
  const appEvents = concreteEventNames ?? [];
  const callbacks = (app?.callback_info ?? app?.callback)?.subscribed_callbacks ?? [];
  const missingVcEvents = eventReadUnreadable
    ? []
    : [...VC_MEETING_APP_EVENTS, ...VC_MEETING_USER_EVENTS].filter(name => !appEvents.includes(name));
  const missingEvents = [...BOT_BASELINE_APP_EVENTS, ...BOT_OPTIONAL_APP_EVENTS].filter(name => !appEvents.includes(name));
  const missingEventWarning = missingEvents.length ? `事件回读缺失：${missingEvents.join(', ')}` : undefined;
  return {
    ok: true,
    scopeCount: readback?.grantedCount ?? 0,
    skippedScopeCount: 0,
    scopeWarning: warning,
    privilegeRangeCount: 0,
    subscribedEventCount: appEvents.length + callbacks.length,
    eventWarning: eventReadUnreadable
      ? (brand === 'lark'
        ? 'Lark 应用信息接口不返回事件订阅，无法回读确认；收不到消息时请到开放平台「事件与回调」核对'
        : missingEventWarning)
      : missingEventWarning,
    missingVcEvents,
    eventModeReady: true,
    redirectConfigured,
    redirectWarning: redirectConfigured ? undefined : '未能确认 OAuth redirect 白名单已生效',
    publishSkipped: true,
  };
}
