import type { IdentityRouteTool } from '../services/trigger-user-auth.js';
import type { BytedcliGrantRegion } from '../platform/bytedcli-grant-regions.js';
import { readPlatformBinding } from '../platform/binding.js';
import { postJson } from '../platform/platform-http.js';
import { jwtClaims } from '../utils/bytecloud-jwt-claims.js';
import { bitscliCompanionOf, codebaseCompanionOf, publishedIdentityShape, renderIdentityEnv } from './cli-identity.js';
import { snapshotPreDispatchGitProcesses } from './current-actor-attestation.js';
import type { DaemonSession } from './types.js';
import { isWebhookCredentialTurn } from './workflow-event-turn.js';

interface TurnCredential {
  appId: string;
  openId: string;
  unionId: string;
  jwt: string;
  username: string;
  expiresAt: number;
  codebase?: { url: string; token: Promise<string | undefined> };
  timer: ReturnType<typeof setTimeout>;
}

const credentials = new Map<string, TurnCredential>();
const gitProcessSnapshots = new WeakMap<DaemonSession, {
  generation: number;
  ordinary: ReadonlySet<string>;
  turns: Map<string, ReadonlySet<string>>;
}>();
const compactJwt = /^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/;

/**
 * The tool-credential lease must not outlive the JWT itself. The platform's
 * `expiresAt` can lag the token's own `exp` (or describe a token that is
 * already expired), and the wrapper disables bytedcli's client-side expiry skew
 * for the export command, so the daemon must enforce the hard expiry here.
 * Clamp to `min(platform lease, JWT exp)`; a JWT without a parseable `exp`
 * keeps the platform lease.
 */
export function effectiveWebhookCredentialExpiryMs(platformExpiresAtMs: number, jwt: string): number {
  const exp = jwtClaims(jwt)?.exp;
  // Any finite numeric exp is a hard expiry claim, including 0 or negative
  // (already expired). Only a missing / non-numeric / non-finite exp keeps the
  // platform lease.
  if (typeof exp === 'number' && Number.isFinite(exp)) {
    return Math.min(platformExpiresAtMs, exp * 1000);
  }
  return platformExpiresAtMs;
}

export function rememberWebhookGitPreDispatchProcesses(ds: DaemonSession, turnId: string, procRoot?: string): void {
  const generation = ds.workerGeneration;
  if (generation === undefined) return;
  let state = gitProcessSnapshots.get(ds);
  if (!state || state.generation !== generation) {
    gitProcessSnapshots.set(ds, state = { generation, ordinary: new Set(), turns: new Map() });
  }
  if (state.turns.has(turnId)) return;
  // Retain the proven ordinary anchors for this worker past a webhook terminal.
  // Consecutive requests, including the idle gap between them, cannot establish
  // the provenance of any newly observed PID.
  state.ordinary = snapshotPreDispatchGitProcesses(ds, state.ordinary, procRoot);
  if (state.turns.size >= 32) state.turns.delete(state.turns.keys().next().value!);
  state.turns.set(turnId, state.ordinary);
}

export function webhookGitPreDispatchProcesses(ds: DaemonSession, turnId: string): ReadonlySet<string> | undefined {
  const state = gitProcessSnapshots.get(ds);
  if (state && state.generation === ds.workerGeneration) return state.turns.get(turnId);
}

export function forgetWebhookGitPreDispatchProcesses(ds: DaemonSession, turnId: string): void {
  gitProcessSnapshots.get(ds)?.turns.delete(turnId);
}

export function clearWebhookToolCredential(turnId: string): void {
  const prior = credentials.get(turnId);
  if (prior) clearTimeout(prior.timer);
  credentials.delete(turnId);
}

export async function bindWebhookToolCredential(
  assertion: string, appId: string, openId: string, unionId: string, turnId: string,
  post: typeof postJson = postJson, binding = readPlatformBinding(),
): Promise<boolean> {
  if (!binding || !isWebhookCredentialTurn(turnId) || credentials.has(turnId)) return false;
  try {
    const endpoint = new URL('/v1/machine/webhook-tool-credential', binding.platformUrl);
    const localHttp = endpoint.protocol === 'http:' && ['localhost', '127.0.0.1', '[::1]'].includes(endpoint.hostname);
    if (endpoint.protocol !== 'https:' && !localHttp) return false;
    const { status, json } = await post(endpoint.toString(), { assertion }, {
      freshConnection: localHttp,
      headers: { authorization: `Bearer ${binding.machineToken}` },
      signal: AbortSignal.timeout(4000),
    });
    if (status !== 200 || !json || typeof json !== 'object') return false;
    const { jwt, username, expiresAt } = json as { jwt?: unknown; username?: unknown; expiresAt?: unknown };
    if (typeof username !== 'string' || !/^[^\s@\x00]{1,128}$/.test(username)
      || typeof jwt !== 'string' || jwt.length > 16384 || !compactJwt.test(jwt)
      || typeof expiresAt !== 'number' || !Number.isSafeInteger(expiresAt) || expiresAt <= Date.now() || credentials.has(turnId)) return false;
    // Never lease a credential beyond the JWT's own exp, even if the platform
    // reports a later expiresAt (or an already-expired token).
    const effectiveExpiresAt = effectiveWebhookCredentialExpiryMs(expiresAt, jwt);
    if (effectiveExpiresAt <= Date.now()) return false;
    const timer = setTimeout(() => clearWebhookToolCredential(turnId), Math.min(2147483647, effectiveExpiresAt - Date.now()));
    timer.unref();
    credentials.set(turnId, { appId, openId, unionId, jwt, username, expiresAt: effectiveExpiresAt, timer });
    return true;
  } catch {
    return false;
  }
}

async function exchangeCodebase(jwt: string, exchangeUrl: string, post: typeof postJson): Promise<string | undefined> {
  try {
    const url = new URL(exchangeUrl);
    if (url.protocol !== 'https:' || url.username || url.password) return;
    const { status, json } = await post(url.toString(), { jwt_token: jwt }, {
      headers: { 'x-jwt-token': jwt, domain: 'tenant;v1' },
      signal: AbortSignal.timeout(4000),
    });
    if (status !== 200 || !json || typeof json !== 'object') return;
    const { code, data } = json as { code?: number; data?: { code_base_token?: unknown } };
    const token = data?.code_base_token;
    if ((code === undefined || code === 0) && typeof token === 'string' && token.length <= 16384 && compactJwt.test(token)) return token;
  } catch { /* the wrapper receives a denial without the upstream response */ }
}

export async function renderWebhookToolCredential(input: {
  tool: Exclude<IdentityRouteTool, 'lark-cli'>;
  turnId: string;
  sessionId: string;
  dataDir: string;
  appId: string;
  openId?: string;
  needsCodebase?: boolean;
  region?: BytedcliGrantRegion;
  exchangeUrl?: string;
  executionStillCurrent: (unionId: string) => boolean;
}, post: typeof postJson = postJson): Promise<string> {
  const { tool, turnId, sessionId, dataDir, appId, openId, executionStillCurrent } = input;
  const deny = (message: string) => renderIdentityEnv({ tool, mode: 'denied', message, turnId, openId });
  const credential = credentials.get(turnId);
  const current = () => credential && credentials.get(turnId) === credential && credential.expiresAt > Date.now()
    && credential.appId === appId && credential.openId === openId && executionStillCurrent(credential.unionId);
  const expired = 'botmux: 本轮 Webhook JWT 已过期或不可用，请用有效 JWT 重新触发。';
  if (!credential || !current()) return deny(expired);
  if (input.region && input.region !== jwtClaims(credential.jwt)?.region) {
    return deny('botmux: 本轮 Webhook JWT 与命令指定的站点不匹配。');
  }
  let codeJwt: string | undefined;
  if (tool === 'codebase' || input.needsCodebase) {
    const url = input.exchangeUrl;
    if (!url) return deny('botmux: 本轮 Webhook 缺少 Codebase 换票配置。');
    const cached = credential.codebase?.url === url ? credential.codebase : undefined;
    const previous = await cached?.token;
    const expiry = previous && jwtClaims(previous)?.exp;
    if (!current()) return deny(expired);
    if (cached && typeof expiry === 'number' && expiry * 1000 <= Date.now() && credential.codebase === cached) credential.codebase = undefined;
    if (credential.codebase?.url !== url) credential.codebase = { url, token: exchangeCodebase(credential.jwt, url, post) };
    const exchange = credential.codebase;
    codeJwt = await exchange.token;
    if (!current()) return deny(expired);
    const newExpiry = codeJwt && jwtClaims(codeJwt)?.exp;
    if (!codeJwt || (typeof newExpiry === 'number' && newExpiry * 1000 <= Date.now())) {
      if (credential.codebase === exchange) credential.codebase = undefined;
      return deny('botmux: 本轮 Webhook JWT 换取 Codebase 凭据失败，命令未执行。');
    }
  }
  const identity = publishedIdentityShape(dataDir, sessionId, {
    tool: 'bytedcli', cloudJwt: credential.jwt, codeJwt, turnId, openId,
    ...(input.region ? { regionalCloudJwts: { [input.region]: credential.jwt } } : {}),
  });
  const env = renderIdentityEnv(tool === 'bytedcli' ? identity
    : tool === 'bitscli' ? { ...bitscliCompanionOf(identity), webhookUsername: credential.username }
      : { ...codebaseCompanionOf(identity), home: identity.home });
  return env.length <= 16_384 ? env : deny('botmux: 本轮 Webhook 工具凭据超过大小限制。');
}
