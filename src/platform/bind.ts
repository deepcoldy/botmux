// `botmux bind` —— 一次性凭证或 Device Auth 风格的 URL 登录绑定。
// 平台地址均来自用户输入或平台响应，开源仓库不写死任何部署域名。
import { closeSync, constants, fstatSync, openSync, readSync } from 'node:fs';
import { spawn } from 'node:child_process';
import { hostname, homedir } from 'node:os';
import { join } from 'node:path';
import {
  resolvePendingPlatformMachineId,
  unbindPlatformAtomic,
  normalizePlatformUrl,
  normalizePersistedPlatformUrl,
  readPlatformBinding,
  readPlatformBindingSnapshot,
  readRetiredPlatformMachineIds,
  readPendingPlatformOAuthCleanup,
  clearPendingPlatformOAuthCleanup,
  rotatePendingPlatformMachineId,
  setPrimaryPlatformBinding,
  upsertPlatformBinding,
  withCurrentPrimaryPlatformBinding,
  type PlatformBinding,
  type PlatformBindingSnapshot,
} from './binding.js';
import { postJson, getJson, type PostJsonOptions, type PostJsonResult } from './platform-http.js';
import {
  companionFromPlatformPair,
  parsePlatformOriginPair,
  platformOriginPairMatches,
  platformOriginPairFromTunnelClaims,
} from './origin-pair.js';
import { callDashboard, type DashboardResult } from '../cli/dashboard-endpoint.js';
import { formatDashboardSuccessLines } from '../cli/dashboard-command.js';
import { readGlobalConfig, mergeGlobalConfig, updateGlobalConfig, type GlobalConfig } from '../global-config.js';
import { isManagedAgentHostCommandContext } from './host-command-context.js';
import { normalizePlatformSubdomainSeparator, platformHistoricalMachineBaseUrlsForBinding, platformMachineBaseUrlForBinding } from './machine-url.js';
import type { repairOpenPlatformRedirects } from '../setup/open-platform-redirect-repair.js';

export const BIND_CREDENTIAL_MAX_BYTES = 64 * 1024;

export interface BindCommandDependencies {
  isAgentContext?: () => boolean;
  postJson?: (url: string, body: unknown, opts?: PostJsonOptions) => Promise<PostJsonResult>;
  getJson?: typeof getJson;
  openBrowser?: (url: string) => void;
  env?: NodeJS.ProcessEnv;
  platform?: NodeJS.Platform;
  hostname?: () => string;
  newMachineId?: () => string;
  now?: () => number;
  sleep?: (ms: number, signal: AbortSignal) => Promise<void>;
  callDashboard?: typeof callDashboard;
  readGlobalConfig?: typeof readGlobalConfig;
  mergeGlobalConfig?: typeof mergeGlobalConfig;
  updateGlobalConfig?: typeof updateGlobalConfig;
  repairOpenPlatformRedirects?: typeof repairOpenPlatformRedirects;
  stdin?: NodeJS.ReadableStream;
}

class BindFailure extends Error {
  constructor(message: string, readonly exitCode = 1) {
    super(message);
  }
}

interface BindSession {
  sessionId: string;
  pollToken: string;
  userCode: string;
  verifyUrl: string;
  expiresInSec: number;
  intervalSec: number;
}

function decodeBindBlob(blob: string): { platformUrl: string; token: string } | null {
  try {
    const obj = JSON.parse(Buffer.from(blob, 'base64url').toString('utf8'));
    if (obj && typeof obj.u === 'string' && typeof obj.t === 'string') {
      return { platformUrl: obj.u, token: obj.t };
    }
  } catch {
    /* not a blob */
  }
  return null;
}

function readTokenFromFile(filePath: string, maxBytes = BIND_CREDENTIAL_MAX_BYTES): string {
  const openFlags = process.platform === 'win32'
    ? constants.O_RDONLY
    : constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK;
  let fd: number;
  try {
    fd = openSync(filePath, openFlags);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === 'ELOOP' || code === 'EMLINK') {
      throw new BindFailure(`拒绝读取符号链接凭证文件: ${filePath}`);
    }
    if (code === 'ENOENT') {
      throw new BindFailure(`凭证文件不存在: ${filePath}`);
    }
    if (code === 'EISDIR') {
      throw new BindFailure(`凭证文件路径不能是目录: ${filePath}`);
    }
    throw new BindFailure(`无法打开凭证文件（${filePath}）: ${error instanceof Error ? error.message : String(error)}`);
  }

  try {
    const stats = fstatSync(fd);
    if (!stats.isFile()) {
      throw new BindFailure(`凭证文件必须是普通文件（拒绝目录、FIFO、设备或套接字）: ${filePath}`);
    }
    if (stats.size > maxBytes) {
      throw new BindFailure(`凭证文件超过 ${maxBytes} 字节上限: ${filePath}`);
    }
    const chunks: Buffer[] = [];
    let total = 0;
    const chunkBuf = Buffer.allocUnsafe(Math.min(8192, maxBytes + 1));
    while (true) {
      const bytesRead = readSync(fd, chunkBuf, 0, chunkBuf.length, null);
      if (bytesRead === 0) break;
      total += bytesRead;
      if (total > maxBytes) {
        throw new BindFailure(`凭证文件超过 ${maxBytes} 字节上限: ${filePath}`);
      }
      chunks.push(Buffer.from(chunkBuf.subarray(0, bytesRead)));
    }
    const value = Buffer.concat(chunks, total).toString('utf8').trim();
    if (!value) {
      throw new BindFailure(`凭证文件为空: ${filePath}`);
    }
    return value;
  } finally {
    closeSync(fd);
  }
}

async function readTokenFromStdin(
  stream: NodeJS.ReadableStream,
  maxBytes = BIND_CREDENTIAL_MAX_BYTES,
): Promise<string> {
  if ((stream as { readableEnded?: boolean }).readableEnded) {
    throw new BindFailure('标准输入绑定凭证为空。');
  }
  const raw = await new Promise<string>((resolve, reject) => {
    const chunks: Buffer[] = [];
    let total = 0;
    let settled = false;
    const cleanup = (): void => {
      stream.off('data', onData);
      stream.off('end', onEnd);
      stream.off('error', onError);
    };
    const finish = (value: string): void => {
      if (settled) return;
      settled = true;
      cleanup();
      // Stop consuming a lingering TTY/pipe after the credential line.
      if ('pause' in stream && typeof stream.pause === 'function') stream.pause();
      resolve(value);
    };
    const fail = (err: Error): void => {
      if (settled) return;
      settled = true;
      cleanup();
      if ('pause' in stream && typeof stream.pause === 'function') stream.pause();
      reject(err);
    };
    const onData = (chunk: Buffer | string): void => {
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk, 'utf8');
      total += buf.length;
      chunks.push(buf);
      // Credentials are single-line. Resolve on the first line ending so an
      // interactive terminal does not wait for EOF (Ctrl-D) after Enter.
      const all = Buffer.concat(chunks, total);
      const nl = Math.min(
        all.indexOf(0x0a) === -1 ? Infinity : all.indexOf(0x0a),
        all.indexOf(0x0d) === -1 ? Infinity : all.indexOf(0x0d),
      );
      if (nl !== Infinity) {
        if (nl > maxBytes) {
          fail(new BindFailure(`标准输入绑定凭证超过 ${maxBytes} 字节上限。`));
          return;
        }
        finish(all.subarray(0, nl).toString('utf8'));
        return;
      }
      if (total > maxBytes) {
        fail(new BindFailure(`标准输入绑定凭证超过 ${maxBytes} 字节上限。`));
        return;
      }
    };
    const onEnd = (): void => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve(Buffer.concat(chunks, total).toString('utf8'));
    };
    const onError = (err: Error): void => {
      fail(new BindFailure(`读取标准输入绑定凭证失败: ${err.message}`));
    };
    stream.on('data', onData);
    stream.on('end', onEnd);
    stream.on('error', onError);
    if ('resume' in stream && typeof stream.resume === 'function') stream.resume();
  });
  const value = raw.trim();
  if (!value) {
    throw new BindFailure('标准输入绑定凭证为空。');
  }
  return value;
}

function defaultSleep(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal.aborted) {
      reject(new Error('aborted'));
      return;
    }
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    const onAbort = (): void => {
      clearTimeout(timer);
      signal.removeEventListener('abort', onAbort);
      reject(new Error('aborted'));
    };
    signal.addEventListener('abort', onAbort, { once: true });
  });
}

function defaultOpenBrowser(url: string, platform: NodeJS.Platform): void {
  const child = spawn(platform === 'darwin' ? 'open' : 'xdg-open', [url], {
    detached: true,
    stdio: 'ignore',
  });
  // xdg-open/open may be missing or may fail asynchronously. Neither outcome
  // should abort binding: the full URL and code are already on the terminal.
  child.on('error', () => { /* manual-copy fallback */ });
  child.unref();
}

function hasSshEnvironment(env: NodeJS.ProcessEnv): boolean {
  return !!(env.SSH_CONNECTION || env.SSH_TTY);
}

function canOpenBrowser(env: NodeJS.ProcessEnv, platform: NodeJS.Platform, disabled: boolean): boolean {
  if (disabled || hasSshEnvironment(env)) return false;
  if (platform === 'darwin') return true;
  return platform === 'linux' && !!(env.DISPLAY || env.WAYLAND_DISPLAY);
}

async function postWithIpFamilyFallback(
  post: NonNullable<BindCommandDependencies['postJson']>,
  url: string,
  body: unknown,
  signal?: AbortSignal,
): Promise<PostJsonResult> {
  const attempts: Array<{ family?: 4 | 6; label: string }> = [
    { label: '默认' },
    { family: 6, label: 'IPv6' },
    { family: 4, label: 'IPv4' },
  ];
  const failures: string[] = [];
  for (const attempt of attempts) {
    if (signal?.aborted) throw new Error('aborted');
    try {
      return await post(url, body, { family: attempt.family, signal });
    } catch (error) {
      if (signal?.aborted) throw error;
      const err = error as { code?: string; message?: string };
      failures.push(`${attempt.label}: ${err.code || err.message || String(error)}`);
    }
  }
  throw new Error(failures.join('；'));
}

function parseBindSession(body: unknown): BindSession {
  const value = (body && typeof body === 'object' ? body : {}) as Record<string, unknown>;
  if (
    typeof value.sessionId !== 'string' || !value.sessionId
    || typeof value.pollToken !== 'string' || !value.pollToken
    || typeof value.userCode !== 'string' || !value.userCode
    || typeof value.verifyUrl !== 'string' || !value.verifyUrl
  ) {
    throw new BindFailure('平台返回的 URL 登录会话字段不完整，未写入绑定。');
  }
  let verify: URL;
  try {
    verify = new URL(value.verifyUrl);
  } catch {
    throw new BindFailure('平台返回了无效的登录链接，未写入绑定。');
  }
  if (verify.protocol !== 'https:' && verify.protocol !== 'http:') {
    throw new BindFailure('平台返回了不安全的登录链接，未写入绑定。');
  }
  const expiresInSec = Number(value.expiresInSec);
  if (!Number.isFinite(expiresInSec) || expiresInSec <= 0) {
    throw new BindFailure('平台返回了无效的登录会话有效期，未写入绑定。');
  }
  const interval = Number(value.intervalSec);
  return {
    sessionId: value.sessionId,
    pollToken: value.pollToken,
    userCode: value.userCode,
    verifyUrl: value.verifyUrl,
    expiresInSec,
    intervalSec: Number.isFinite(interval) ? Math.min(10, Math.max(1, interval)) : 2,
  };
}

/** Keep response detail useful without ever copying an HTML/non-JSON response
 * body to the terminal. JSON contributes only protocol-style identifier fields. */
function sanitizeRebindDetail(detail: string): string {
  const value = detail.trim();
  const response = /^(?:HTTP\s+)?(\d{3})(?:\s+([\s\S]*))?$/i.exec(value);
  if (response) {
    const status = response[1]!;
    const body = response[2]?.trim() ?? '';
    if (!body) return `HTTP ${status}`;
    try {
      const parsed = JSON.parse(body) as Record<string, unknown> | null;
      const fields = parsed && typeof parsed === 'object' && !Array.isArray(parsed)
        ? ['error', 'reason', 'code']
          .map(key => parsed[key])
          .filter((entry): entry is string => typeof entry === 'string' && /^[A-Za-z0-9_.-]{1,80}$/.test(entry))
        : [];
      return `HTTP ${status}${fields.length > 0 ? ` ${fields.join(' ')}` : '（JSON 响应）'}`;
    } catch {
      const kind = /<[a-z][^>]*>/i.test(body) ? 'HTML' : '非 JSON';
      return `HTTP ${status}（${kind} 响应体已省略）`;
    }
  }
  if (/<[a-z][^>]*>/i.test(value)) return 'HTML 响应体已省略';
  return value.replace(/[\x00-\x1f\x7f]+/g, ' ').slice(0, 200);
}

async function notifyPlatformRebind(deps: BindCommandDependencies = {}): Promise<DashboardResult> {
  try {
    const result = await (deps.callDashboard ?? callDashboard)({
      configDir: join(homedir(), '.botmux'),
      defaultPort: 7891,
      envPort: process.env.BOTMUX_DASHBOARD_PORT,
      path: '/__cli/platform-rebind',
    });
    if (result.ok || !result.detail) return result;
    return { ...result, detail: sanitizeRebindDetail(result.detail) };
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    return { ok: false, reason: 'http-error', detail: sanitizeRebindDetail(detail) };
  }
}

function isHardRebindFailure(result: DashboardResult): boolean {
  return !result.ok && ['http-error', 'auth-failed', 'wrong-service'].includes(result.reason);
}

function rebindHttpStatus(result: DashboardResult): number | null {
  if (result.ok || !result.detail) return null;
  const match = /^(?:HTTP\s+)?(\d{3})\b/i.exec(result.detail.trim());
  return match ? Number(match[1]) : null;
}

function rebindNeedsRestart(result: DashboardResult): boolean {
  if (result.ok) return false;
  const status = rebindHttpStatus(result);
  return result.reason === 'auth-failed' || status === 401 || status === 403
    || (result.reason === 'wrong-service' && status === 404);
}

function warnHardRebindFailure(result: DashboardResult, committedAction: string): void {
  if (!isHardRebindFailure(result)) return;
  if (rebindNeedsRestart(result)) {
    const status = rebindHttpStatus(result);
    console.error(
      `⚠️ ${committedAction}，但运行中的后台服务版本较旧或认证未刷新${status ? `（HTTP ${status}）` : ''}；请执行 botmux restart 立即生效。`,
    );
  } else {
    const detail = result.ok ? '' : result.detail || result.reason;
    console.error(`⚠️ ${committedAction}，但运行中的隧道未确认刷新（${detail}）；请执行 botmux restart 后重试，或检查 dashboard 状态。`);
  }
  process.exitCode = 1;
}

function warnCommittedConfigFailure(committedAction: string, error: unknown): void {
  console.error(`⚠️ ${committedAction}，但全局配置更新失败（${error instanceof Error ? error.message : String(error)}）；继续执行后续通知等收尾步骤。`);
  process.exitCode = 1;
}

function machineRemoteUrl(binding: PlatformBinding): string {
  const base = platformMachineBaseUrlForBinding(binding);
  if (!base) throw new Error(`无效的平台绑定地址: ${binding.platformUrl}`);
  return base;
}


/** 绑定已经提交后补齐本机所有自建飞书 Bot 的回调白名单。登录态缺失、超时或
 *  单 Bot 失败都只给下一步指引，绝不把已成功的 bind 改判为失败。 */
async function repairRedirectsAfterBinding(deps: BindCommandDependencies): Promise<void> {
  try {
    const repair = deps.repairOpenPlatformRedirects
      ?? (await import('../setup/open-platform-redirect-repair.js')).repairOpenPlatformRedirects;
    const outcome = await repair();
    if (outcome.ok) {
      // 合法的空目标集（bots.json 可读但没有可修复的飞书 Bot）不是「已补齐」，
      // 用中性说明，避免在一个 Bot 都没检查时打印成功勾选。
      if (outcome.results.length === 0) {
        console.log('  本机没有符合条件的自建飞书 Bot，跳过开放平台回调白名单补齐。');
        return;
      }
      const incomplete = outcome.results.filter(item => item.status !== 'fixed' && item.status !== 'unchanged');
      if (incomplete.length === 0) console.log('  已自动检查并补齐本机飞书 Bot 的开放平台回调白名单 ✓');
      else console.log(`  ⚠️ ${incomplete.length} 个 Bot 的回调白名单未完全补齐；可在 Dashboard 设置页扫码重试（绑定已成功）`);
      return;
    }
    const guidance = outcome.reason === 'login_required'
      ? '没有可用的飞书开放平台登录态；请在 Dashboard 设置页点击「修复全部 Bot 回调」并扫码'
      : outcome.message;
    console.log(`  ⚠️ 开放平台回调白名单未自动补齐：${guidance}（绑定已成功）`);
  } catch (error) {
    console.log(`  ⚠️ 开放平台回调白名单自动修复失败：${error instanceof Error ? error.message : String(error)}（绑定已成功）`);
  }
}

async function finishSuccessfulBinding(
  binding: PlatformBinding,
  makePrimary: boolean,
  deps: BindCommandDependencies,
  snapshot: PlatformBindingSnapshot,
  pendingMachineId?: string,
  expectedBinding?: PlatformBinding | null,
  aliasBinding?: PlatformBinding,
): Promise<void> {
  const saved = upsertPlatformBinding(binding, {
    makePrimary,
    expectedSnapshot: snapshot,
    companionAuthorityUrls: aliasBinding
      ? [aliasBinding.platformUrl, binding.platformUrl]
      : binding.companionOrigins !== undefined ? [binding.platformUrl] : [],
    pendingMachineId,
    expectedBinding,
  });
  const isPrimary = saved.primary === binding.platformUrl;
  const patch: { remoteAccess?: boolean; oauthRedirectBase?: string; oauthRedirectBaseSource?: 'platform_auto' } = {};
  let configUpdated = true;
  try {
    const derivePatch = (current: GlobalConfig, primaryBinding: PlatformBinding | null): typeof patch => {
      const next: typeof patch = {};
      if (!primaryBinding) return next;
      // 只有用户从未显式设置过时，首次/后续绑定才把 remoteAccess 落为 true。
      // 显式 false、loopback 与手工 OAuth 永远优先。
      if (current.remoteAccess === undefined) next.remoteAccess = true;
      const initializeAutomaticOAuth = current.oauthRedirectBase === undefined && current.remoteAccess !== false;
      const refreshAutomaticOAuth = current.oauthRedirectBaseSource === 'platform_auto'
        && typeof current.oauthRedirectBase === 'string';
      if (initializeAutomaticOAuth || refreshAutomaticOAuth) {
        const nextBase = machineRemoteUrl(primaryBinding);
        // Secondary rebinds commonly leave the primary callback unchanged. Avoid a
        // pointless config rewrite and its failure window in that case.
        if (current.oauthRedirectBase !== nextBase || current.oauthRedirectBaseSource !== 'platform_auto') {
          next.oauthRedirectBase = nextBase;
          next.oauthRedirectBaseSource = 'platform_auto';
        }
      }
      return next;
    };
    const lockedUpdate = deps.updateGlobalConfig
      ?? (deps.readGlobalConfig === undefined && deps.mergeGlobalConfig === undefined ? updateGlobalConfig : undefined);
    if (lockedUpdate) {
      withCurrentPrimaryPlatformBinding(primaryBinding => {
        lockedUpdate(current => {
          const next = derivePatch(current, primaryBinding);
          Object.assign(patch, next);
          return next;
        });
      });
    } else {
      const current = (deps.readGlobalConfig ?? readGlobalConfig)();
      withCurrentPrimaryPlatformBinding(primaryBinding => {
        // Another bind may have committed since our upsert returned. Pin and use
        // the latest primary so this older completion cannot restore its own
        // stale machine callback after the newer generation has already won.
        const next = derivePatch(current, primaryBinding);
        Object.assign(patch, next);
        if (Object.keys(next).length > 0) (deps.mergeGlobalConfig ?? mergeGlobalConfig)(next);
      });
    }
  } catch (error) {
    configUpdated = false;
    warnCommittedConfigFailure('本地绑定已写入', error);
  }
  if (configUpdated && patch.oauthRedirectBase) {
    console.log(`  OAuth 回调地址: ${patch.oauthRedirectBase}/oauth/callback（已由平台绑定自动启用）`);
  }

  console.log(`✓ 已绑定到平台 ${binding.platformUrl}${isPrimary ? ' [主平台]' : ''}`);
  console.log(`  机器名: ${binding.name || '(未命名)'}`);
  console.log(`  机器 ID: ${binding.machineId}`);

  const notification = await notifyPlatformRebind(deps);
  const connected = notification.ok;
  if (connected) {
    console.log('  已通知运行中的 botmux 刷新平台隧道 ✓（无需重启）');
    if (isPrimary) {
      const current = await (deps.callDashboard ?? callDashboard)({
        configDir: join(homedir(), '.botmux'),
        defaultPort: 7891,
        envPort: process.env.BOTMUX_DASHBOARD_PORT,
        path: '/__cli/current',
      });
      if (current.ok) {
        const [primary, ...rest] = formatDashboardSuccessLines(current);
        console.log(`  面板: ${primary}`);
        for (const line of rest) console.log(`  ${line}`);
      } else {
        console.log(`  远程面板: ${machineRemoteUrl(binding)}`);
      }
    } else {
      console.log(`  远程面板: ${machineRemoteUrl(binding)}`);
    }
  } else {
    console.log(`  远程面板: ${machineRemoteUrl(binding)}`);
    warnHardRebindFailure(notification, '本地绑定已写入');
    if (!isHardRebindFailure(notification)) {
      console.log('  未确认运行中的 botmux —— 在线 dashboard 会在 30 秒内对账，离线时下次启动自动连接。');
    }
  }
  await repairRedirectsAfterBinding(deps);
}

interface BindOriginPlan {
  platformUrl: string;
  companionOrigins?: string[];
  /** A previously authenticated binding whose machine identity can be reused. */
  aliasBinding?: PlatformBinding;
  /** A known companion was probed but failed health/exact-pair verification. */
  companionProbeRejected?: boolean;
}

async function resolveBindOriginPlan(
  requestedOrigin: string,
  bindings: readonly PlatformBinding[],
  deps: BindCommandDependencies,
): Promise<BindOriginPlan> {
  // Existing unit tests inject only POST and local HTTP integration servers are
  // intentionally single-origin. Production HTTPS binds use the real GET.
  const get = deps.getJson ?? (deps.postJson ? undefined : getJson);
  if (!get || new URL(requestedOrigin).protocol !== 'https:') return { platformUrl: requestedOrigin };
  let directFailure = false;
  try {
    const response = await get(`${requestedOrigin}/api/config`, { timeoutMs: 3_000, freshConnection: true });
    if (response.status >= 200 && response.status < 300) {
      const pair = parsePlatformOriginPair(response.json);
      const companion = companionFromPlatformPair(requestedOrigin, pair);
      const aliasBinding = pair && companion
        ? bindings.find(binding => binding.platformUrl !== requestedOrigin
          && binding.companionOrigins?.includes(requestedOrigin) === true
          && platformOriginPairMatches(pair, [binding.platformUrl, requestedOrigin]))
        : undefined;
      return {
        platformUrl: requestedOrigin,
        ...(companion ? { companionOrigins: [companion] } : {}),
        ...(aliasBinding ? { aliasBinding } : {}),
      };
    }
  } catch {
    directFailure = true;
  }
  const existing = bindings.find(binding => binding.platformUrl === requestedOrigin);
  if (!directFailure || !existing?.companionOrigins?.length) return { platformUrl: requestedOrigin };
  let rejected = false;
  for (const candidate of existing.companionOrigins) {
    const expected: readonly [string, string] = [requestedOrigin, candidate];
    try {
      const health = await get(`${candidate}/healthz`, { timeoutMs: 2_000, freshConnection: true });
      if (health.status < 200 || health.status >= 300) { rejected = true; continue; }
      const config = await get(`${candidate}/api/config`, { timeoutMs: 2_000, freshConnection: true });
      if (config.status < 200 || config.status >= 300) { rejected = true; continue; }
      const pair = parsePlatformOriginPair(config.json);
      if (!platformOriginPairMatches(pair, expected)) { rejected = true; continue; }
      console.log(`  原平台入口不可达，已切换到通过健康检查与双域配置核验的同平台入口: ${candidate}`);
      return { platformUrl: candidate, companionOrigins: [requestedOrigin], aliasBinding: existing };
    } catch {
      rejected = true;
    }
  }
  return { platformUrl: requestedOrigin, companionProbeRejected: rejected };
}

function assertBindResponseMachineIdentity(plan: BindOriginPlan, responseMachineId: unknown): void {
  if (plan.aliasBinding && typeof responseMachineId === 'string'
    && responseMachineId !== plan.aliasBinding.machineId) {
    throw new BindFailure('同平台双域入口返回了不同的机器身份，已拒绝自动复用旧绑定；请核对平台机器归属后重试。');
  }
}

function companionOriginsFromBindResponse(
  plan: BindOriginPlan,
  payload: { viewerBaseUrl?: unknown; tunnelBaseUrl?: unknown },
): string[] | undefined {
  // Older/single-origin servers omit tunnelBaseUrl. viewerBaseUrl alone is not
  // treated as a pair, matching the registered ACK contract.
  if (payload.tunnelBaseUrl === undefined) {
    if (plan.companionOrigins?.length) {
      throw new BindFailure('平台绑定响应缺少同次双域确认字段，本次未写入绑定；请确认平台各入口版本一致后重试。');
    }
    return undefined;
  }
  const pair = platformOriginPairFromTunnelClaims(payload);
  const companion = companionFromPlatformPair(plan.platformUrl, pair);
  if (!companion) {
    throw new BindFailure('平台绑定响应的双域元数据无效或不包含实际机器入口，本次未写入绑定。');
  }
  if (plan.companionOrigins
    && (plan.companionOrigins.length !== 1 || plan.companionOrigins[0] !== companion)) {
    throw new BindFailure('平台双域元数据在绑定过程中发生变化，本次未写入绑定；请重新执行 bind 以重新核验。');
  }
  return [companion];
}

async function bindWithCredential(
  credential: string,
  platformOverride: string | undefined,
  makePrimary: boolean,
  nameOverride: string | undefined,
  deps: BindCommandDependencies,
): Promise<void> {
  const decoded = decodeBindBlob(credential);
  let platformUrl: string;
  let code: string;
  if (decoded) {
    platformUrl = normalizePlatformUrl(decoded.platformUrl);
    code = decoded.token;
  } else {
    platformUrl = normalizePlatformUrl(platformOverride || deps.env?.BOTMUX_PLATFORM_URL || process.env.BOTMUX_PLATFORM_URL || '');
    code = credential;
  }
  const snapshot = readPlatformBindingSnapshot();
  const plan = await resolveBindOriginPlan(platformUrl, snapshot.bindings, deps);
  platformUrl = plan.platformUrl;
  const existing = snapshot.bindings.find(binding => binding.platformUrl === platformUrl) ?? null;
  const machineId = existing?.machineId ?? plan.aliasBinding?.machineId
    ?? resolvePendingPlatformMachineId(platformUrl, deps.newMachineId);
  const name = nameOverride || existing?.name || plan.aliasBinding?.name || (deps.hostname ?? hostname)();
  const response = await postWithIpFamilyFallback(
    deps.postJson ?? postJson,
    `${platformUrl}/api/bind`,
    { code, machineId },
  ).catch((error: unknown) => {
    const companionHint = plan.companionProbeRejected
      ? '；已知伴生入口也未通过健康检查或双域配置核验，请检查两侧网络后重试'
      : '';
    throw new BindFailure(`连接平台失败（${platformUrl}）: ${error instanceof Error ? error.message : String(error)}${companionHint}`);
  });
  const body = response.json as {
    machineId?: string;
    machineToken?: string;
    error?: string;
    viewerBaseUrl?: unknown;
    tunnelBaseUrl?: unknown;
    subdomainSeparator?: unknown;
  };
  if (response.status < 200 || response.status >= 300 || !body.machineToken) {
    const reason = body.error || `HTTP ${response.status}`;
    const hint = reason.includes('invalid') || reason.includes('expired') ? '；绑定凭证无效或已过期，请回平台重新生成' : '';
    throw new BindFailure(`绑定失败: ${reason}${hint}`);
  }
  assertBindResponseMachineIdentity(plan, body.machineId);
  const companionOrigins = companionOriginsFromBindResponse(plan, body);
  const subdomainSeparator = normalizePlatformSubdomainSeparator(body.subdomainSeparator, platformUrl);
  await finishSuccessfulBinding({
    platformUrl,
    machineId: existing?.machineId || plan.aliasBinding?.machineId || body.machineId || machineId,
    machineToken: body.machineToken,
    name,
    ...(companionOrigins ? { companionOrigins } : {}),
    ...(subdomainSeparator ? { subdomainSeparator } : {}),
  }, makePrimary, deps, snapshot, machineId, existing, plan.aliasBinding);
}

function isMachineRetiredResponse(response: PostJsonResult): boolean {
  const body = (response.json && typeof response.json === 'object' ? response.json : {}) as { error?: unknown };
  return body.error === 'machine_retired';
}

async function bindWithUrlLogin(
  platformUrl: string,
  makePrimary: boolean,
  noOpen: boolean,
  nameOverride: string | undefined,
  deps: BindCommandDependencies,
  fresh = false,
): Promise<void> {
  const snapshot = readPlatformBindingSnapshot();
  const plan = await resolveBindOriginPlan(platformUrl, snapshot.bindings, deps);
  platformUrl = plan.platformUrl;
  const existing = snapshot.bindings.find(binding => binding.platformUrl === platformUrl) ?? null;
  let bindingRevision = snapshot.revision;
  let machineId: string;
  if (fresh) {
    const rotation = rotatePendingPlatformMachineId(platformUrl, deps.newMachineId, {
      expectedRevision: bindingRevision,
    });
    machineId = rotation.machineId;
    bindingRevision = rotation.revision;
  } else {
    machineId = existing?.machineId ?? plan.aliasBinding?.machineId
      ?? resolvePendingPlatformMachineId(platformUrl, deps.newMachineId);
  }
  let rotatedIdentity = fresh;
  let automaticRotationUsed = false;
  const retiredRequestMachineIds = new Set(readRetiredPlatformMachineIds(platformUrl));
  const name = nameOverride || existing?.name || plan.aliasBinding?.name || (deps.hostname ?? hostname)();
  const post = deps.postJson ?? postJson;
  const controller = new AbortController();
  let interrupted = false;
  const onSigint = (): void => {
    interrupted = true;
    controller.abort();
  };
  const rotateRetiredMachineId = (): void => {
    if (automaticRotationUsed) {
      retiredRequestMachineIds.add(machineId);
      rotatePendingPlatformMachineId(platformUrl, deps.newMachineId, {
        expectedMachineId: machineId,
        expectedRevision: bindingRevision,
        retiredMachineId: machineId,
        recordRetiredOnly: true,
      });
      throw new BindFailure(
        `新机器 ID 仍被平台判定为已停用（machine_retired），已停止自动重试。请稍后执行 botmux bind ${platformUrl} --fresh；若仍失败，请联系平台管理员检查机器停用记录。`,
      );
    }
    retiredRequestMachineIds.add(machineId);
    const rotation = rotatePendingPlatformMachineId(platformUrl, deps.newMachineId, {
      expectedMachineId: machineId,
      expectedRevision: bindingRevision,
      reuseDifferentPending: true,
      retiredMachineId: machineId,
    });
    machineId = rotation.machineId;
    bindingRevision = rotation.revision;
    automaticRotationUsed = true;
    rotatedIdentity = true;
    console.log('检测到原机器 ID 已在平台解绑停用，已自动分配新机器 ID 重新发起绑定。');
  };
  process.once('SIGINT', onSigint);
  try {
    // A terminal machine_retired from either create or poll abandons the current
    // session and restarts create exactly once with a durably rotated identity.
    while (true) {
      let created: PostJsonResult;
      try {
        created = await postWithIpFamilyFallback(post, `${platformUrl}/api/bind-sessions`, {
          machineId,
          hostname: name,
        }, controller.signal);
      } catch (error) {
        if (interrupted) throw new BindFailure('已取消 URL 登录绑定，未写入绑定。', 130);
        throw new BindFailure(`连接平台失败（${platformUrl}）: ${error instanceof Error ? error.message : String(error)}`);
      }
      // A late HTTP completion after SIGINT must not rotate durable state.
      if (interrupted) throw new BindFailure('已取消 URL 登录绑定，未写入绑定。', 130);
      if (isMachineRetiredResponse(created)) {
        rotateRetiredMachineId();
        continue;
      }
      if (created.status === 404) {
        throw new BindFailure('该平台暂未启用 URL 登录绑定，请改用平台网页生成的 botmux bind <绑定凭证> 命令。');
      }
      if (created.status < 200 || created.status >= 300) {
        const body = created.json as { error?: string };
        throw new BindFailure(`创建 URL 登录会话失败: ${body.error || `HTTP ${created.status}`}`);
      }
      const session = parseBindSession(created.json);
      console.log('请在浏览器中确认这台机器的绑定：');
      console.log(`  确认码: ${session.userCode}`);
      console.log(`  登录链接: ${session.verifyUrl}`);

      const env = deps.env ?? process.env;
      const platform = deps.platform ?? process.platform;
      if (canOpenBrowser(env, platform, noOpen)) {
        try {
          if (deps.openBrowser) deps.openBrowser(session.verifyUrl);
          else defaultOpenBrowser(session.verifyUrl, platform);
          console.log('  已尝试自动打开浏览器；若未打开，请手动复制上述链接。');
        } catch {
          console.log('  未能自动打开浏览器，请手动复制上述链接。');
        }
      } else {
        console.log('  当前为无头/SSH 环境或已指定 --no-open，请复制链接到浏览器打开。');
      }

      const now = deps.now ?? Date.now;
      const sleep = deps.sleep ?? defaultSleep;
      const deadline = now() + session.expiresInSec * 1_000;
      const intervalMs = session.intervalSec * 1_000;
      const pollUrl = `${platformUrl}/api/bind-sessions/${encodeURIComponent(session.sessionId)}/poll`;
      let restartWithRotatedId = false;

      while (!restartWithRotatedId) {
        if (interrupted) throw new BindFailure('已取消 URL 登录绑定，未写入绑定。', 130);
        if (now() >= deadline) throw new BindFailure('URL 登录会话已超时，请重新执行 botmux bind。');
        try {
          await sleep(intervalMs, controller.signal);
        } catch {
          throw new BindFailure('已取消 URL 登录绑定，未写入绑定。', 130);
        }
        if (now() >= deadline) throw new BindFailure('URL 登录会话已超时，请重新执行 botmux bind。');

        let polled: PostJsonResult;
        try {
          polled = await postWithIpFamilyFallback(post, pollUrl, {
            pollToken: session.pollToken,
            machineId,
          }, controller.signal);
        } catch (error) {
          if (interrupted) throw new BindFailure('已取消 URL 登录绑定，未写入绑定。', 130);
          console.error(`  轮询暂时失败，将在会话有效期内重试: ${error instanceof Error ? error.message : String(error)}`);
          continue;
        }
        if (interrupted) throw new BindFailure('已取消 URL 登录绑定，未写入绑定。', 130);
        if (now() >= deadline) throw new BindFailure('URL 登录会话已超时，请重新执行 botmux bind。');
        const body = (polled.json && typeof polled.json === 'object' ? polled.json : {}) as {
          status?: string;
          machineId?: string;
          machineToken?: string;
          error?: string;
          viewerBaseUrl?: unknown;
          tunnelBaseUrl?: unknown;
          subdomainSeparator?: unknown;
        };
        if (isMachineRetiredResponse(polled)) {
          rotateRetiredMachineId();
          restartWithRotatedId = true;
          break;
        }
        if (body.status === 'denied') throw new BindFailure('平台已拒绝本次绑定，未写入绑定。');
        if (body.status === 'expired') throw new BindFailure('URL 登录会话已过期，请重新执行 botmux bind。');
        if (polled.status === 410) throw new BindFailure('URL 登录会话已被消费（HTTP 410），请重新执行 botmux bind。');
        if (polled.status === 404) throw new BindFailure('URL 登录会话不存在或已过期，请重新执行 botmux bind。');
        if (polled.status === 429 || polled.status >= 500) {
          console.error(`  平台暂时不可用（HTTP ${polled.status}），继续等待确认。`);
          continue;
        }
        if (polled.status < 200 || polled.status >= 300) {
          throw new BindFailure(`轮询 URL 登录状态失败: ${body.error || `HTTP ${polled.status}`}`);
        }
        if (body.status === 'pending') continue;
        if (body.status !== 'approved') throw new BindFailure('平台返回了未知的 URL 登录状态，未写入绑定。');
        if (!body.machineToken) throw new BindFailure('平台已批准登录，但响应缺少 machineToken，未写入绑定。');
        assertBindResponseMachineIdentity(plan, body.machineId);
        const companionOrigins = companionOriginsFromBindResponse(plan, body);
        if (body.machineId !== undefined && (typeof body.machineId !== 'string' || !body.machineId.trim())) {
          throw new BindFailure('平台已批准登录，但响应包含无效的 machineId，未写入绑定。');
        }
        const approvedMachineId = body.machineId === undefined ? machineId : body.machineId.trim();
        const echoedRetiredRequest = retiredRequestMachineIds.has(approvedMachineId);
        const echoedReplacedCommitted = rotatedIdentity && existing !== null
          && (approvedMachineId === existing.machineId || approvedMachineId === existing.requestMachineId);
        if (approvedMachineId !== machineId && (echoedRetiredRequest || echoedReplacedCommitted)) {
          throw new BindFailure(`平台在新机器 ID 获批后仍返回已停用的旧机器 ID，未写入绑定；请执行 botmux bind ${platformUrl} --fresh 重试。`);
        }
        const subdomainSeparator = normalizePlatformSubdomainSeparator(body.subdomainSeparator, platformUrl);
        await finishSuccessfulBinding({
          platformUrl,
          // Rotation must not be undone by the stale pre-request snapshot. A
          // server-assigned ID remains authoritative; requestMachineId records
          // the actual pending generation for conditional cleanup.
          machineId: rotatedIdentity ? approvedMachineId : existing?.machineId || plan.aliasBinding?.machineId || body.machineId || machineId,
          machineToken: body.machineToken,
          name,
          ...(companionOrigins ? { companionOrigins } : {}),
          ...(subdomainSeparator ? { subdomainSeparator } : {}),
        }, makePrimary, deps, { ...snapshot, revision: bindingRevision }, machineId, existing, plan.aliasBinding);
        return;
      }
    }
  } finally {
    process.removeListener('SIGINT', onSigint);
  }
}

function printBindings(bindings: PlatformBinding[], primary: string | null): void {
  if (bindings.length === 0) {
    console.log('当前没有已绑定的平台。');
    return;
  }
  for (const binding of bindings) {
    console.log(`${binding.platformUrl === primary ? '[主平台] ' : ''}${binding.platformUrl}`);
    console.log(`  machineId: ${binding.machineId}`);
    console.log(`  name: ${binding.name || '(未命名)'}`);
  }
}

function bindUsage(log: (line: string) => void = console.error): void {
  log('用法:');
  log('  botmux bind <https://平台地址> [--fresh] [--primary|--default] [--no-open] [--name <机器名>]');
  log('  botmux bind <绑定凭证> [--platform <平台地址>] [--primary|--default] [--name <机器名>]');
  log('  botmux bind --token-file <文件路径> [--platform <平台地址>] [--primary|--default] [--name <机器名>]');
  log('  botmux bind --token-stdin [--platform <平台地址>] [--primary|--default] [--name <机器名>]');
  log('  botmux bind list [--json]');
  log('  botmux bind default <平台地址>');
  log('  推荐使用平台根地址进行 URL 登录；旧版平台仍可使用 base64 绑定凭证。');
  log('  --fresh 仅用于 URL 登录：强制分配新机器 ID，不复用本地旧绑定或待完成 ID。');
  log('  --token-stdin 读取标准输入首行凭证（管道输入或终端粘贴后回车即可，无需 Ctrl-D）。');
}

export async function cmdBind(
  args: string[],
  dependencies: BindCommandDependencies = {},
): Promise<void> {
  // Refuse before parsing credentials, reading host bindings, or touching the network.
  if ((dependencies.isAgentContext ?? isManagedAgentHostCommandContext)()) {
    console.error('❌ botmux bind 只能在宿主终端执行；AI CLI 会话不能消费绑定凭证或修改机器归属。');
    process.exitCode = 2;
    return;
  }
  try {
    if (args.includes('--help') || args.includes('-h')) {
      bindUsage(console.log);
      return;
    }
    if (args[0] === 'list' || args.includes('--list')) {
      const json = args.includes('--json');
      if (args.some(arg => !['list', '--list', '--json'].includes(arg))) throw new BindFailure('bind list 仅支持 --json。');
      const snapshot = readPlatformBindingSnapshot();
      const bindings = snapshot.bindings;
      const primary = snapshot.primary?.platformUrl ?? null;
      if (json) {
        console.log(JSON.stringify({
          primary,
          bindings: bindings.map(({ platformUrl, machineId, name, teams }) => ({ platformUrl, machineId, name, teams })),
        }, null, 2));
      } else {
        printBindings(bindings, primary);
      }
      return;
    }
    if (args[0] === 'default') {
      if (args.length !== 2 || !args[1]) throw new BindFailure('用法: botmux bind default <平台地址>');
      const binding = setPrimaryPlatformBinding(args[1]);
      try {
        const current = (dependencies.readGlobalConfig ?? readGlobalConfig)();
        if (current.oauthRedirectBaseSource === 'platform_auto' && typeof current.oauthRedirectBase === 'string') {
          const nextBase = machineRemoteUrl(binding);
          if (current.oauthRedirectBase !== nextBase) {
            (dependencies.mergeGlobalConfig ?? mergeGlobalConfig)({
              oauthRedirectBase: nextBase,
              oauthRedirectBaseSource: 'platform_auto',
            });
            console.log(`  OAuth 回调地址已随主平台更新: ${nextBase}/oauth/callback`);
          }
        }
      } catch (error) {
        warnCommittedConfigFailure('主平台已在本地切换', error);
      }
      console.log(`✓ 主平台已切换为 ${binding.platformUrl}`);
      const notification = await notifyPlatformRebind(dependencies);
      if (notification.ok) console.log('  已通知运行中的 botmux 刷新平台隧道 ✓（无需重启）');
      else {
        warnHardRebindFailure(notification, '主平台已在本地切换');
        if (!isHardRebindFailure(notification)) {
          console.log('  未确认运行中的 botmux；在线 dashboard 会在 30 秒内对账，离线时下次启动生效。');
        }
      }
      return;
    }

    let credential = '';
    let tokenFile: string | undefined;
    let tokenStdin = false;
    let platformOverride: string | undefined;
    let makePrimary = false;
    let noOpen = false;
    let fresh = false;
    let name: string | undefined;
    for (let i = 0; i < args.length; i++) {
      const arg = args[i];
      if (arg === '--primary' || arg === '--default') makePrimary = true;
      else if (arg === '--no-open') noOpen = true;
      else if (arg === '--fresh') fresh = true;
      else if (arg === '--name') {
        name = args[++i];
        if (!name) throw new BindFailure('--name 需要一个非空机器名。');
      } else if (arg.startsWith('--name=')) {
        name = arg.slice('--name='.length);
        if (!name) throw new BindFailure('--name 需要一个非空机器名。');
      } else if (arg === '--platform' || arg === '-p') {
        platformOverride = args[++i];
        if (!platformOverride) throw new BindFailure(`${arg} 需要平台地址。`);
      } else if (arg.startsWith('--platform=')) {
        platformOverride = arg.slice('--platform='.length);
        if (!platformOverride) throw new BindFailure('--platform 需要平台地址。');
      } else if (arg === '--token-file') {
        if (tokenFile !== undefined) throw new BindFailure('不能重复指定 --token-file。');
        const next = args[++i];
        if (!next) throw new BindFailure('--token-file 需要一个非空文件路径。');
        tokenFile = next;
      } else if (arg.startsWith('--token-file=')) {
        if (tokenFile !== undefined) throw new BindFailure('不能重复指定 --token-file。');
        const value = arg.slice('--token-file='.length);
        if (!value) throw new BindFailure('--token-file 需要一个非空文件路径。');
        tokenFile = value;
      } else if (arg === '--token-stdin') {
        if (tokenStdin) throw new BindFailure('不能重复指定 --token-stdin。');
        tokenStdin = true;
      } else if (arg.startsWith('-')) throw new BindFailure(`未知参数: ${arg}`);
      else if (!credential) credential = arg;
      else throw new BindFailure(`多余参数: ${arg}`);
    }
    if (credential && tokenFile !== undefined) {
      throw new BindFailure('位置参数凭证与 --token-file 不能同时使用。');
    }
    if (credential && tokenStdin) {
      throw new BindFailure('位置参数凭证与 --token-stdin 不能同时使用。');
    }
    if (tokenFile !== undefined && tokenStdin) {
      throw new BindFailure('--token-file 与 --token-stdin 不能同时使用。');
    }
    const urlLogin = /^[a-z][a-z0-9+.-]*:\/\//i.test(credential);
    if (fresh && !urlLogin && (credential || tokenFile !== undefined || tokenStdin)) {
      throw new BindFailure('--fresh 仅支持 botmux bind <https://平台地址>；旧版绑定凭证继续复用原机器 ID。');
    }
    if (tokenFile !== undefined) {
      const fileCredential = readTokenFromFile(tokenFile);
      await bindWithCredential(fileCredential, platformOverride, makePrimary, name, dependencies);
      return;
    }
    if (tokenStdin) {
      const stdinCredential = await readTokenFromStdin(dependencies.stdin ?? process.stdin);
      await bindWithCredential(stdinCredential, platformOverride, makePrimary, name, dependencies);
      return;
    }
    if (!credential) {
      bindUsage();
      process.exitCode = 1;
      return;
    }
    if (urlLogin) {
      const platformUrl = normalizePlatformUrl(credential);
      await bindWithUrlLogin(platformUrl, makePrimary, noOpen, name, dependencies, fresh);
    } else {
      await bindWithCredential(credential, platformOverride, makePrimary, name, dependencies);
    }
  } catch (error) {
    console.error(`❌ ${error instanceof Error ? error.message : String(error)}`);
    process.exitCode = error instanceof BindFailure ? error.exitCode : 1;
  }
}

function machineRemoteUrlMatchesPlatform(configured: string, platformUrl: string): boolean {
  try {
    const callback = new URL(configured);
    const platform = new URL(normalizePersistedPlatformUrl(platformUrl));
    if (callback.protocol !== platform.protocol
      || callback.pathname !== '/' || callback.search || callback.hash) {
      return false;
    }
    const host = callback.host;
    const platformHost = platform.host;
    const machineLabelLooksValid = (label: string): boolean => /^m-[a-z0-9-]+$/i.test(label);
    // 嵌套形态：m-<id>.<platform-host>（分隔符 "."）。
    const nestedSuffix = `.${platformHost}`;
    if (host.endsWith(nestedSuffix)
      && machineLabelLooksValid(host.slice(0, -nestedSuffix.length))) {
      return true;
    }
    // 扁平形态：m-<id>-<platform-host>（平台下发 "-"）。仅在平台主机满足扁平
    // 资格时接受，避免把 apex 等不可能生成扁平地址的主机上的误配回调判为本机地址。
    if (normalizePlatformSubdomainSeparator('-', platform.href) === '-') {
      const flatSuffix = `-${platformHost}`;
      if (host.endsWith(flatSuffix)
        && machineLabelLooksValid(host.slice(0, -flatSuffix.length))) {
        return true;
      }
    }
    return false;
  } catch {
    return false;
  }
}

export async function cmdUnbind(
  argsOrDependencies: string[] | BindCommandDependencies = [],
  maybeDependencies: BindCommandDependencies = {},
): Promise<void> {
  const args = Array.isArray(argsOrDependencies) ? argsOrDependencies : [];
  const dependencies = Array.isArray(argsOrDependencies) ? maybeDependencies : argsOrDependencies;
  if ((dependencies.isAgentContext ?? isManagedAgentHostCommandContext)()) {
    console.error('❌ botmux unbind 只能在宿主终端执行。');
    process.exitCode = 2;
    return;
  }
  try {
    if (args.length > 1 || (args[0] === '--all' && args.length !== 1)) {
      throw new BindFailure('用法: botmux unbind [平台地址 | --all]');
    }
    const current = (dependencies.readGlobalConfig ?? readGlobalConfig)();
    const configured = typeof current.oauthRedirectBase === 'string' && current.oauthRedirectBase.trim()
      ? current.oauthRedirectBase.trim().replace(/\/+$/, '') : undefined;
    // One locked operation收口 binding 删除 / pending 清理 / revision 推进，
    // 避免「读到空 → approval 提交 → 取消」之类的临界区交叠留下绑定或复活。
    const outcome = args[0] === '--all'
      ? unbindPlatformAtomic({ mode: 'all' }, configured)
      : args[0]
        ? unbindPlatformAtomic({ mode: 'url', url: args[0] }, configured)
        : unbindPlatformAtomic({ mode: 'sole' }, configured);

    if (outcome.kind === 'multiple') {
      console.error('当前绑定了多个平台；为避免误删，请指定 <平台地址> 或 --all：');
      printBindings(outcome.bindings, readPlatformBinding()?.platformUrl ?? null);
      process.exitCode = 1;
      return;
    }
    // Cleanup is deliberately before the empty/pending early returns: exact
    // identity/base records persisted before deletion make manual retries safe.
    if (configured) {
      const removed = outcome.kind === 'removed' || outcome.kind === 'all' ? outcome.removed : [];
      const scopedUrl = args[0] && args[0] !== '--all'
        ? normalizePersistedPlatformUrl(args[0]) : undefined;
      const pending = readPendingPlatformOAuthCleanup();
      let stale = removed.some(binding => platformHistoricalMachineBaseUrlsForBinding(binding).includes(configured))
        || pending.some(item => item.configuredBase === configured
          && (scopedUrl === undefined || item.platformUrl === scopedUrl));
      // The generic matcher has no machine identity. Use it only when no removed
      // row is available and provenance is automatic; never guess with a manual
      // callback or override an exact identity mismatch from this unbind.
      if (!stale && removed.length === 0 && scopedUrl
        && current.oauthRedirectBaseSource === 'platform_auto') {
        stale = machineRemoteUrlMatchesPlatform(configured, scopedUrl);
      }
      // An auto-provenance value on a completely empty sole binding store is
      // always safe to retire, including a no-argument retry.
      if (!stale && outcome.kind === 'empty' && !args[0]
        && current.oauthRedirectBaseSource === 'platform_auto') stale = true;
      if (stale) {
        const automatic = current.oauthRedirectBaseSource === 'platform_auto';
        (dependencies.mergeGlobalConfig ?? mergeGlobalConfig)(automatic
          ? { oauthRedirectBase: undefined, oauthRedirectBaseSource: null }
          : { oauthRedirectBase: null });
        clearPendingPlatformOAuthCleanup(configured, scopedUrl);
        console.log('  已清除解绑平台的 OAuth 回调基址，后续授权退回本机回环粘贴流程');
      }
    }
    if (outcome.kind === 'empty') {
      // Explicit `unbind <url>` on a platform with neither binding nor pending
      // restores the baseline non-zero "not bound" failure (even when other
      // platforms remain), instead of claiming there are no bindings.
      if (args[0] && args[0] !== '--all') {
        throw new BindFailure(`平台尚未绑定: ${normalizePersistedPlatformUrl(args[0])}`);
      }
      console.log('当前没有已绑定的平台。');
      return;
    }
    if (outcome.kind === 'pending-only') {
      console.log(outcome.platformUrl
        ? `✓ 已清理待完成的平台绑定 ${outcome.platformUrl}`
        : '当前没有已绑定的平台（已清理待完成的绑定状态）。');
      return;
    }

    const targetLabel = outcome.kind === 'removed' ? outcome.platformUrl : undefined;
    console.log(targetLabel
      ? `✓ 已解除平台绑定 ${targetLabel}`
      : '✓ 已解除全部平台绑定');
    console.log('  平台下发的客户端默认值已按需清理，用户 config.json 保持不变');
    const notification = await notifyPlatformRebind(dependencies);
    if (notification.ok) console.log('  已通知运行中的 botmux 热切平台隧道 ✓（无需重启）');
    else {
      warnHardRebindFailure(notification, '本地绑定已解除');
      if (!isHardRebindFailure(notification)) {
        console.log('  未确认运行中的 dashboard；在线时会在 30 秒内对账，离线时下次启动使用最新绑定。');
      }
    }
  } catch (error) {
    console.error(`❌ ${error instanceof Error ? error.message : String(error)}`);
    process.exitCode = error instanceof BindFailure ? error.exitCode : 1;
  }
}
