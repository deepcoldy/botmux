/**
 * Machine-side hosted-bot enrollment.
 *
 * The one-time code and returned hbt stay inside this module's exchange/apply
 * call. Only the four runtime credential fields reach the 0600 file; bots.json
 * receives a path reference and non-secret identity, never code/hbt.
 */
import { createHash } from 'node:crypto';
import { chmodSync, lstatSync, mkdirSync, readFileSync } from 'node:fs';
import { dirname, isAbsolute, join } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { readPlatformBindingByUrl, type PlatformBinding } from '../../../platform/binding.js';
import { postJson, getJson, type PostJsonResult } from '../../../platform/platform-http.js';
import { isVerifiedSamePlatformAlias, parsePlatformOriginPair } from '../../../platform/origin-pair.js';
import {
  readSecureHostFileSync,
  withSecureHostParentSync,
  type SecureHostParentHandle,
} from '../../../platform/secure-host-file.js';
import { withFileLock } from '../../../utils/file-lock.js';
import { runDurableConfigMutation } from '../../../services/durable-config-mutation.js';
import { mutateBotsJsonAtomic } from '../../../setup/bots-store.js';
import { assertUniqueBotProcessNames, hasOwnerEntry } from '../../../setup/bot-config-editor.js';
import { validateCredentials } from '../../../setup/verify-permissions.js';
import { parseBotConfigsFromText } from '../../../bot-registry.js';
import { normalizeOpenApiBaseUrl } from '../open-api-base-url.js';
import {
  hostedFenceEquals,
  normalizeHostedCredential,
  normalizeHostedFenceNumber,
  normalizeHostedGenerationState,
} from './hosted-credential.js';
import {
  normalizeHostedPlatformUrl,
  parseLarkTransportConfig,
  type LarkTransportConfig,
} from './transport-config.js';

export const HOSTED_BOT_APPLY_ENROLLMENT_PATH = '/api/hosted-bots/apply-enrollment';
export const HOSTED_BOT_ENROLL_PATH = '/v1/hosted-bot/enroll';
export const HOSTED_BOT_MACHINE_CLAIM_PATH = '/v1/hosted-bot/machine-claim';
export const HOSTED_BOT_MACHINE_UNBIND_PATH = '/v1/hosted-bot/machine-unbind';

const ENROLLMENT_CODE_MAX_LENGTH = 4096;
const HOSTED_TOKEN_MAX_LENGTH = 16_384;
const HOSTED_ID_MAX_LENGTH = 200;
const PLATFORM_ERROR_CODES = new Set([
  'hosted_edge_disabled',
  'tsp_identity_not_registered',
  'invalid_enrollment_code',
  'enrollment_code_expired',
  'enrollment_code_used',
  'hosted_bot_conflict',
  'hosted_bot_not_found',
  'invalid',
  'invalid_hosted_credential',
  'hosted_bot_state_changed',
  'store_unavailable',
  'invalid_machine_token',
  'machine_revoked',
  'machine_ownership_mismatch',
  'machine_offline',
  'ownership_verification_failed',
]);

export type HostedEnrollmentErrorCode =
  | 'invalid_enrollment_request'
  | 'platform_not_bound'
  | 'enrollment_exchange_failed'
  | 'invalid_enrollment_response'
  | 'hosted_edge_disabled'
  | 'tsp_identity_not_registered'
  | 'invalid_enrollment_code'
  | 'enrollment_code_expired'
  | 'enrollment_code_used'
  | 'hosted_bot_conflict'
  | 'hosted_bot_not_found'
  | 'invalid_hosted_credential'
  | 'hosted_bot_state_changed'
  | 'store_unavailable'
  | 'invalid_machine_token'
  | 'machine_revoked'
  | 'machine_ownership_mismatch'
  | 'machine_offline'
  | 'ownership_verification_failed'
  | 'bot_not_found'
  | 'bot_already_exists'
  | 'bot_owner_required'
  | 'enrollment_brand_conflict'
  | 'enrollment_conflict'
  | 'credential_write_failed'
  | 'config_write_failed'
  | 'lifecycle_failed'
  | 'rollback_failed'
  | 'hosted_on_other_platform'
  | 'previous_platform_not_bound'
  | 'previous_platform_unbind_unsupported'
  | 'previous_platform_unbind_failed'
  | 'cross_platform_handoff_incomplete'
  | 'bot_not_hosted'
  | 'revert_invalid_app_secret'
  | 'revert_secret_validation_failed'
  | 'revert_platform_unbind_failed';

export class HostedEnrollmentError extends Error {
  constructor(
    readonly code: HostedEnrollmentErrorCode,
    message: string,
    readonly statusCode = 400,
    readonly previousPlatformUrl?: string,
  ) {
    super(message);
    this.name = 'HostedEnrollmentError';
  }
}

export interface HostedBotEnrollmentRequest {
  platformUrl: string;
  hostedBotId: string;
  appId: string;
  brand: 'feishu' | 'lark';
  openApiBaseUrl?: string;
  enrollmentCode: string;
  generation: number | string;
  incarnation: number | string;
  mode: 'ws';
  authMode: 'client_assertion' | 'app_secret';
  /** Explicit permission to replace a different hosted platform after unbinding it. */
  allowCrossPlatformOverride?: boolean;
  /** Continue even when the previous platform cannot confirm the unbind. */
  forceCrossPlatformOverride?: boolean;
}

export interface HostedBotEnrollmentResult {
  ok: true;
  appId: string;
  hostedBotId: string;
  transportMode: 'hosted';
  restarted: boolean;
}

export interface HostedBotRevertDirectRequest {
  appId: string;
  appSecret: string;
  /** Continue locally when the old platform cannot confirm machine-unbind. */
  forceLocal?: boolean;
}

export interface HostedBotRevertDirectResult {
  ok: true;
  appId: string;
  transportMode: 'direct';
  restarted: boolean;
  /** False only for an explicit forceLocal continuation; the UI must tell the user to unbind manually. */
  platformUnbindConfirmed: boolean;
}

export function parseHostedBotRevertDirectRequest(raw: unknown): HostedBotRevertDirectRequest {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new HostedEnrollmentError('invalid_enrollment_request', '切回直连请求必须是 JSON 对象');
  }
  const value = raw as Record<string, unknown>;
  if (Object.keys(value).some(key => key !== 'appId' && key !== 'appSecret' && key !== 'forceLocal')) {
    throw new HostedEnrollmentError('invalid_enrollment_request', '切回直连请求包含未知字段');
  }
  if (value.forceLocal !== undefined && typeof value.forceLocal !== 'boolean') {
    throw new HostedEnrollmentError('invalid_enrollment_request', 'forceLocal 必须是布尔值');
  }
  const appId = token(value.appId, 'appId', 80);
  if (!/^cli_[A-Za-z0-9]{1,64}$/.test(appId)) {
    throw new HostedEnrollmentError('invalid_enrollment_request', 'appId 格式无效');
  }
  const appSecret = typeof value.appSecret === 'string' ? value.appSecret.trim() : '';
  if (!appSecret || appSecret.length > 256 || /[\x00-\x1f\x7f]/.test(appSecret)) {
    throw new HostedEnrollmentError('invalid_enrollment_request', 'App Secret 不能为空或包含控制字符');
  }
  return {
    appId,
    appSecret,
    ...(value.forceLocal !== undefined ? { forceLocal: value.forceLocal as boolean } : {}),
  };
}

export interface HostedEnrollmentLocalOptions {
  createBot?: Record<string, unknown>;
  beforeCommit?: () => void;
  onCommitted?: () => void;
}

interface ExchangeResult {
  hbt: string;
  id?: string;
  hostedBotId?: string;
  machineId?: string;
  appId?: string;
  generation?: number | string;
  incarnation?: number | string;
}

interface LifecycleResult {
  ok: boolean;
  message?: string;
  /** start-bot distinguishes a fresh incarnation from an idempotent no-op. */
  state?: string;
  freshIncarnation?: true;
  generation?: number;
}

export interface HostedEnrollmentServiceOptions {
  botsJsonPath: string;
  readBinding?: (platformUrl: string) => PlatformBinding | null;
  exchange?: (binding: PlatformBinding, request: HostedBotEnrollmentRequest) => Promise<ExchangeResult>;
  validateDirectCredentials?: typeof validateCredentials;
  unbindPost?: typeof postJson;
  configGet?: typeof getJson;
  log?: (message: string, extra?: Record<string, unknown>) => void;
  runConfigMutation?: <T>(mutation: () => Promise<T>) => Promise<T>;
  isRunning: (appId: string) => boolean;
  stopBot: (appId: string) => Promise<LifecycleResult>;
  startBot: (appId: string, options?: { requireFreshIncarnation?: boolean }) => Promise<LifecycleResult>;
}

function token(value: unknown, field: string, maxLength = HOSTED_ID_MAX_LENGTH): string {
  if (typeof value !== 'string' || !value || value.length > maxLength || /[\s\p{Cc}]/u.test(value)) {
    throw new HostedEnrollmentError('invalid_enrollment_request', `${field} 格式无效`);
  }
  return value;
}

function fence(value: unknown, field: string): number {
  try {
    return normalizeHostedFenceNumber(value, field);
  } catch {
    throw new HostedEnrollmentError('invalid_enrollment_request', `${field} 格式无效`);
  }
}

export function parseHostedBotEnrollmentRequest(raw: unknown): HostedBotEnrollmentRequest {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new HostedEnrollmentError('invalid_enrollment_request', '托管接入请求必须是 JSON 对象');
  }
  const value = raw as Record<string, unknown>;
  const allowed = new Set([
    'platformUrl', 'hostedBotId', 'appId', 'brand', 'openApiBaseUrl',
    'enrollmentCode', 'generation', 'incarnation', 'mode', 'authMode',
    'allowCrossPlatformOverride', 'forceCrossPlatformOverride',
  ]);
  if (Object.keys(value).some(key => !allowed.has(key))) {
    throw new HostedEnrollmentError('invalid_enrollment_request', '托管接入请求包含未知字段');
  }
  for (const field of ['allowCrossPlatformOverride', 'forceCrossPlatformOverride'] as const) {
    if (value[field] !== undefined && typeof value[field] !== 'boolean') {
      throw new HostedEnrollmentError('invalid_enrollment_request', `${field} 必须是布尔值`);
    }
  }
  const appId = token(value.appId, 'appId', 80);
  if (!/^cli_[A-Za-z0-9]{1,64}$/.test(appId)) {
    throw new HostedEnrollmentError('invalid_enrollment_request', 'appId 格式无效');
  }
  if (value.brand !== 'feishu' && value.brand !== 'lark') {
    throw new HostedEnrollmentError('invalid_enrollment_request', 'brand 必须是 feishu 或 lark');
  }
  if (value.mode !== 'ws') {
    throw new HostedEnrollmentError('invalid_enrollment_request', '托管接入仅支持 ws 模式');
  }
  if (value.authMode !== 'client_assertion' && value.authMode !== 'app_secret') {
    throw new HostedEnrollmentError('invalid_enrollment_request', 'authMode 格式无效');
  }
  let platformUrl: string;
  let openApiBaseUrl: string | undefined;
  try {
    platformUrl = normalizeHostedPlatformUrl(value.platformUrl);
    if (value.openApiBaseUrl !== undefined) openApiBaseUrl = normalizeOpenApiBaseUrl(value.openApiBaseUrl);
  } catch {
    throw new HostedEnrollmentError('invalid_enrollment_request', '平台或 OpenAPI 地址无效');
  }
  return {
    platformUrl,
    hostedBotId: token(value.hostedBotId, 'hostedBotId'),
    appId,
    brand: value.brand,
    ...(openApiBaseUrl ? { openApiBaseUrl } : {}),
    enrollmentCode: token(value.enrollmentCode, 'enrollmentCode', ENROLLMENT_CODE_MAX_LENGTH),
    generation: fence(value.generation, 'generation'),
    incarnation: fence(value.incarnation, 'incarnation'),
    mode: 'ws',
    authMode: value.authMode,
    ...(value.allowCrossPlatformOverride !== undefined
      ? { allowCrossPlatformOverride: value.allowCrossPlatformOverride as boolean } : {}),
    ...(value.forceCrossPlatformOverride !== undefined
      ? { forceCrossPlatformOverride: value.forceCrossPlatformOverride as boolean } : {}),
  };
}

function responseRecord(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return {};
  const root = value as Record<string, unknown>;
  return root.data && typeof root.data === 'object' && !Array.isArray(root.data)
    ? { ...root, ...(root.data as Record<string, unknown>) }
    : root;
}

function platformError(status: number, payload: unknown): HostedEnrollmentError {
  const record = responseRecord(payload);
  const rawCode = typeof record.error === 'string' ? record.error : record.code;
  const normalizedCode = rawCode === 'invalid' ? 'invalid_enrollment_code' : rawCode;
  if (typeof normalizedCode === 'string' && PLATFORM_ERROR_CODES.has(normalizedCode)) {
    return new HostedEnrollmentError(
      normalizedCode as HostedEnrollmentErrorCode,
      normalizedCode === 'hosted_edge_disabled'
        ? '中心化平台尚未启用 Hosted Edge，请联系平台管理员开启后重试'
        : normalizedCode === 'tsp_identity_not_registered'
          ? '平台尚未登记该应用的无密钥认证身份，请完成身份登记后重试'
          : normalizedCode === 'store_unavailable'
            ? '平台存储暂不可用，请稍后重试'
            : '平台拒绝了本次托管接入，请重新获取一次性接入码',
      normalizedCode === 'hosted_bot_conflict' || normalizedCode === 'hosted_bot_state_changed' ? 409
        : normalizedCode === 'store_unavailable' ? 503 : 400,
    );
  }
  return new HostedEnrollmentError(
    'enrollment_exchange_failed',
    `平台接入码交换失败（HTTP ${status || 'unknown'}）`,
    status === 401 || status === 403 ? 502 : 400,
  );
}

/** Exchange through the explicitly selected binding; never use primary implicitly. */
export async function exchangeHostedEnrollmentCode(
  binding: PlatformBinding,
  enrollmentCode: string,
  options: {
    post?: (url: string, body: unknown, opts?: { timeoutMs?: number; headers?: Record<string, string>; freshConnection?: boolean }) => Promise<PostJsonResult>;
    timeoutMs?: number;
  } = {},
): Promise<ExchangeResult> {
  let response: PostJsonResult;
  try {
    response = await (options.post ?? postJson)(
      `${binding.platformUrl.replace(/\/+$/, '')}${HOSTED_BOT_ENROLL_PATH}`,
      { code: enrollmentCode },
      {
        headers: { authorization: `Bearer ${binding.machineToken}` },
        timeoutMs: options.timeoutMs ?? 10_000,
        freshConnection: true,
      },
    );
  } catch {
    throw new HostedEnrollmentError('enrollment_exchange_failed', '平台接入码交换网络请求失败', 502);
  }
  const record = responseRecord(response.json);
  const knownError = typeof record.error === 'string' && PLATFORM_ERROR_CODES.has(record.error)
    ? record.error
    : typeof record.code === 'string' && PLATFORM_ERROR_CODES.has(record.code) ? record.code : undefined;
  if (knownError) throw platformError(response.status, record);
  if (response.status < 200 || response.status >= 300) throw platformError(response.status, response.json);
  try {
    return {
      hbt: token(record.credential, 'credential', HOSTED_TOKEN_MAX_LENGTH),
      id: token(record.id, 'id'),
      hostedBotId: token(record.hostedBotId, 'hostedBotId'),
      machineId: token(record.machineId, 'machineId'),
      appId: token(record.appId, 'appId', 80),
      generation: fence(record.issuedAtGeneration, 'issuedAtGeneration'),
      incarnation: fence(record.incarnation, 'incarnation'),
    };
  } catch {
    throw new HostedEnrollmentError('invalid_enrollment_response', '平台未返回完整有效的托管凭证', 502);
  }
}

export interface HostedMachineClaim {
  handoffUrl: string;
  expiresAt: string;
}

/** Create the short-lived, owner-bound browser handoff without sending appSecret. */
export async function requestHostedMachineClaim(
  binding: PlatformBinding,
  appId: string,
  options: { post?: typeof postJson; timeoutMs?: number } = {},
): Promise<HostedMachineClaim> {
  let response: PostJsonResult;
  try {
    response = await (options.post ?? postJson)(
      `${binding.platformUrl.replace(/\/+$/, '')}${HOSTED_BOT_MACHINE_CLAIM_PATH}`,
      { appId },
      { headers: { authorization: `Bearer ${binding.machineToken}` },
        timeoutMs: options.timeoutMs ?? 10_000, freshConnection: true },
    );
  } catch {
    throw new HostedEnrollmentError('enrollment_exchange_failed', '平台托管确认链接创建失败', 502);
  }
  const record = responseRecord(response.json);
  const rawCode = typeof record.error === 'string' ? record.error : record.code;
  if (typeof rawCode === 'string' && PLATFORM_ERROR_CODES.has(rawCode)) throw platformError(response.status, record);
  if (response.status < 200 || response.status >= 300) throw platformError(response.status, response.json);
  try {
    const claimId = token(record.claimId, 'claimId');
    if (record.appId !== appId || record.machineId !== binding.machineId
      || typeof record.platformUrl !== 'string'
      || normalizeHostedPlatformUrl(record.platformUrl) !== binding.platformUrl
      || typeof record.expiresAt !== 'string'
      || !Number.isFinite(Date.parse(record.expiresAt))
      || typeof record.handoffPath !== 'string') throw new Error('invalid claim');
    const target = new URL(record.handoffPath, binding.platformUrl);
    const allowedQuery = new Set(['machineId', 'appId', 'claimId', 'brand', 'source']);
    const queryKeys = [...target.searchParams.keys()];
    // Reject parameter pollution: searchParams.get returns the first value, so a
    // duplicated claimId/brand could smuggle a conflicting value to the page.
    const hasDuplicateQuery = queryKeys.length !== new Set(queryKeys).size;
    if (target.origin !== binding.platformUrl
      || target.pathname !== '/hosted-bots'
      || target.username || target.password || target.hash
      || hasDuplicateQuery
      || queryKeys.some(key => !allowedQuery.has(key))
      || !['feishu', 'lark'].includes(target.searchParams.get('brand') ?? '')
      || target.searchParams.get('claimId') !== claimId
      || target.searchParams.get('appId') !== appId
      || target.searchParams.get('machineId') !== binding.machineId
      || target.searchParams.get('source') !== 'dashboard') throw new Error('invalid handoff');
    return { handoffUrl: target.toString(), expiresAt: record.expiresAt };
  } catch {
    throw new HostedEnrollmentError('invalid_enrollment_response', '平台返回的托管确认链接未通过同源性校验', 502);
  }
}

function credentialPath(botsJsonPath: string, appId: string): string {
  if (!isAbsolute(botsJsonPath)) {
    throw new HostedEnrollmentError('config_write_failed', 'bots.json 必须使用绝对路径', 500);
  }
  return join(dirname(botsJsonPath), 'hosted-creds', `${appId}.json`);
}

function assertCredentialDirectory(path: string): void {
  try {
    mkdirSync(path, { recursive: true, mode: 0o700 });
    const stat = lstatSync(path);
    if (!stat.isDirectory() || stat.isSymbolicLink()) throw new Error('not a directory');
    chmodSync(path, 0o700);
  } catch {
    throw new HostedEnrollmentError('credential_write_failed', '托管凭证目录无法安全创建为 0700', 500);
  }
}

function credentialSha256(raw: string | null): string | null {
  return raw === null ? null : createHash('sha256').update(raw).digest('hex');
}

/** Absence is idempotent progress; a present different generation is a conflict. */
function credentialDigestMatches(current: string | null, expected: string | null): boolean {
  return current === null || current === expected;
}

type SynchronousCredentialResult<T> = T extends PromiseLike<unknown> ? never : T;

/** Serialize every hosted-credential read/modify/write across CLI and Dashboard processes. */
function withLockedCredential<T>(
  path: string,
  mutation: (parent: SecureHostParentHandle) => SynchronousCredentialResult<T>,
): T {
  assertCredentialDirectory(dirname(path));
  return withSecureHostParentSync<T>(
    path,
    parent => parent.withLeafLock<T>(() => mutation(parent)) as SynchronousCredentialResult<T>,
  ) as SynchronousCredentialResult<T>;
}

function writeCredential(path: string, raw: string): void {
  try {
    withLockedCredential(path, parent => { parent.writeLeaf(raw); });
  } catch (error) {
    if (error instanceof HostedEnrollmentError) throw error;
    throw new HostedEnrollmentError('credential_write_failed', '托管凭证无法按 0600 原子写入', 500);
  }
}

/**
 * Roll back only the credential generation written by this operation. If another
 * process replaced it, preserve that newer value and surface a conflict instead.
 */
function restoreCredential(path: string, previous: string | null, expectedCurrent: string): void {
  try {
    withLockedCredential(path, parent => {
      const current = parent.readLeaf();
      // A failed write may have reported an error before replacing the leaf.
      if (current === previous) return;
      if (credentialSha256(current) !== credentialSha256(expectedCurrent)) {
        throw new HostedEnrollmentError(
          'enrollment_conflict',
          '托管凭据已被其它操作更新，已保留新值且未执行旧凭据恢复',
          409,
        );
      }
      if (previous === null) parent.removeLeaf();
      else parent.writeLeaf(previous);
    });
  } catch (error) {
    if (error instanceof HostedEnrollmentError) throw error;
    throw new HostedEnrollmentError('credential_write_failed', '托管凭据条件恢复未确认成功', 500);
  }
}

/** Atomic check→remove for revert; a newer generation is never an unlink target. */
function removeCredentialForRevert(path: string, expectedSha256: string | null): void {
  try {
    withLockedCredential(path, parent => {
      const current = parent.readLeaf();
      if (!credentialDigestMatches(credentialSha256(current), expectedSha256)) {
        throw new HostedEnrollmentError(
          'enrollment_conflict',
          '托管凭据已切换到新代次，直连恢复配置保留且新凭据未被删除，请核对后重试',
          409,
        );
      }
      parent.removeLeaf();
    });
  } catch (error) {
    if (error instanceof HostedEnrollmentError) throw error;
    throw new HostedEnrollmentError('credential_write_failed', '托管凭据条件删除未确认成功', 500);
  }
}

function publicError(error: unknown): HostedEnrollmentError {
  return error instanceof HostedEnrollmentError
    ? error
    : new HostedEnrollmentError('config_write_failed', '托管配置写入失败', 500);
}

/**
 * Compare the in-memory record against a row read back from disk. The file is
 * JSON, so an own key whose value is `undefined` (dropped by JSON.stringify)
 * must not read as drift: Node's isDeepStrictEqual distinguishes
 * `{ a: undefined }` from `{}` while the persisted row can only ever be the
 * JSON-normalized shape.
 */
function samePersistedSnapshot(memoryRecord: unknown, diskRecord: unknown): boolean {
  try {
    return isDeepStrictEqual(JSON.parse(JSON.stringify(memoryRecord)), diskRecord);
  } catch {
    return false;
  }
}

/** The onboarding manager's cooperative-cancel signal, defined without a cycle. */
function isCancellationError(error: unknown): boolean {
  return error instanceof Error && error.name === 'OnboardingCancelledError';
}

interface ExistingHostedPlatform {
  platformUrl: string;
  hostedBotId?: string;
  credentialRef?: string;
}

interface SamePlatformAliasProof {
  previousBinding: PlatformBinding;
  requestBinding: PlatformBinding;
}

function sameBindingAuthority(left: PlatformBinding | null, right: PlatformBinding): boolean {
  if (!left || left.platformUrl !== right.platformUrl
    || left.machineId !== right.machineId || left.machineToken !== right.machineToken
    || (left.bindingGeneration ?? 0) !== (right.bindingGeneration ?? 0)) return false;
  const leftCompanions = left.companionOrigins ?? [];
  const rightCompanions = right.companionOrigins ?? [];
  return leftCompanions.length === rightCompanions.length
    && leftCompanions.every((origin, index) => origin === rightCompanions[index]);
}

function existingHostedPlatform(row: Record<string, unknown> | undefined): ExistingHostedPlatform | undefined {
  const transport = row?.larkTransport;
  if (!transport || typeof transport !== 'object' || Array.isArray(transport)) return undefined;
  const value = transport as Record<string, unknown>;
  if (value.mode !== 'hosted') return undefined;
  try {
    return {
      platformUrl: normalizeHostedPlatformUrl(value.platformUrl),
      ...(typeof value.hostedBotId === 'string' ? { hostedBotId: value.hostedBotId } : {}),
      ...(typeof value.credentialRef === 'string' ? { credentialRef: value.credentialRef } : {}),
    };
  } catch {
    return undefined;
  }
}

function crossPlatformOperationId(
  request: HostedBotEnrollmentRequest,
  previous: ExistingHostedPlatform,
): string {
  // Stable across process restarts and one-time-code retries: the old platform
  // can deduplicate a repeated release even if the first response was lost.
  const digest = createHash('sha256').update(JSON.stringify([
    previous.platformUrl,
    request.platformUrl,
    request.appId,
    previous.hostedBotId ?? null,
    request.hostedBotId,
    normalizeHostedFenceNumber(request.generation, 'generation'),
    normalizeHostedFenceNumber(request.incarnation, 'incarnation'),
  ])).digest('base64url');
  return `hosted-cross-platform-${digest}`;
}

function revertDirectOperationId(
  appId: string,
  hosted: ExistingHostedPlatform & { hostedBotId: string },
  credentialSnapshot: string | null,
): string {
  // Include the current credential incarnation so a later re-enrollment of the
  // same hostedBotId cannot be mistaken for an already-completed old release.
  // Only the SHA-256 digest leaves this process; raw credential material is
  // never put on the wire or into logs.
  const digest = createHash('sha256').update(JSON.stringify([
    hosted.platformUrl, appId, hosted.hostedBotId, credentialSnapshot,
  ])).digest('base64url');
  return `hosted-revert-direct-${digest}`;
}

function hasActivationConflict(row: Record<string, unknown>): boolean {
  return row.activationPending === true || Boolean(
    row.activationStarting || row.activationDeactivating || row.activationCommitted,
  );
}

interface PreparedHostedEnrollmentMutation {
  existing: Record<string, unknown> | undefined;
  previousRecord: Record<string, unknown> | null;
  nextRecord: Record<string, unknown>;
  next: Record<string, unknown>[];
  created: boolean;
  activationPending: boolean;
}

/**
 * Pure read-only validation and next-state builder for hosted enrollment.
 * Executed both before irreversible side effects (remote unbind, one-time code
 * exchange, 0600 credential write) and again inside the atomic bots.json lock
 * to prevent TOCTOU drift.
 */
function prepareHostedEnrollmentMutation(
  previous: readonly unknown[],
  request: HostedBotEnrollmentRequest,
  local: HostedEnrollmentLocalOptions,
  transport: LarkTransportConfig,
): PreparedHostedEnrollmentMutation {
  const index = previous.findIndex(
    entry => entry && typeof entry === 'object' && !Array.isArray(entry)
      && (entry as Record<string, unknown>).larkAppId === request.appId,
  );
  const existing = index >= 0 ? previous[index] as Record<string, unknown> : undefined;
  if (!existing && !local.createBot) {
    throw new HostedEnrollmentError('bot_not_found', '目标 Bot 不存在，请先完成本机 Bot 配置', 404);
  }
  if (existing && local.createBot) {
    throw new HostedEnrollmentError('bot_already_exists', '目标 Bot 已存在，已拒绝覆盖', 409);
  }
  if (!existing && (!Array.isArray(local.createBot?.allowedUsers) || !hasOwnerEntry(local.createBot.allowedUsers as string[]))) {
    throw new HostedEnrollmentError('bot_owner_required', '新托管 Bot 必须先确认 owner');
  }
  if (!existing && request.authMode === 'client_assertion'
    && (local.createBot?.allowedUsers as unknown[]).some(entry => typeof entry === 'string' && /^ou_/.test(entry))) {
    throw new HostedEnrollmentError('bot_owner_required', '新无密钥 Bot 的 owner 不能使用未经目标应用验证的 open_id');
  }
  if (existing && (existing.activationStarting || existing.activationDeactivating || existing.activationCommitted)) {
    throw new HostedEnrollmentError('enrollment_conflict', '目标 Bot 正在进行其它激活变更', 409);
  }
  const source = existing ?? local.createBot!;
  if (source.larkAppId !== request.appId) {
    throw new HostedEnrollmentError('invalid_enrollment_request', '新 Bot 的 appId 与托管身份不一致');
  }
  const sourceBrand = source.brand === 'lark' ? 'lark' : 'feishu';
  if (sourceBrand !== request.brand) {
    throw new HostedEnrollmentError('enrollment_brand_conflict', '目标 Bot 的飞书品牌与托管身份不一致', 409);
  }
  const nextRecord: Record<string, unknown> = {
    ...source,
    larkAppId: request.appId,
    larkTransport: transport,
    ...(request.brand === 'lark' ? { brand: 'lark' } : {}),
    ...(request.openApiBaseUrl ? { openApiBaseUrl: request.openApiBaseUrl } : {}),
  };
  // Hosted runtime never consumes direct credentials. Remove them from the
  // committed hosted row rather than carrying old secrets into the new mode.
  delete nextRecord.larkAppSecret;
  delete nextRecord.clientAssertion;
  // A new hosted generation supersedes any interrupted direct recovery.
  delete nextRecord[HOSTED_REVERT_PENDING_FIELD];
  const next = [...previous] as Record<string, unknown>[];
  if (existing) next[index] = nextRecord;
  else next.push(nextRecord);
  assertUniqueBotProcessNames(next);
  parseBotConfigsFromText(JSON.stringify(next));
  return {
    existing,
    previousRecord: existing ? { ...existing } : null,
    nextRecord,
    next,
    created: !existing,
    activationPending: nextRecord.activationPending === true,
  };
}

const HOSTED_REVERT_PENDING_FIELD = 'hostedRevertPending';

interface HostedRevertPending {
  version: 1;
  /** Non-secret origin identity needed to finish or retry the one-way handoff. */
  source: ExistingHostedPlatform;
  /** Null only when forceLocal continued before an unbind request could be sent. */
  operationId: string | null;
  managedCredentialSha256: string | null;
  releaseCredentialSha256: string | null;
  platformUnbindConfirmed: boolean;
}

function isDirectRevertRow(row: Record<string, unknown>): boolean {
  return row.larkTransport === undefined
    || samePersistedSnapshot({ mode: 'direct' }, row.larkTransport);
}

function validCredentialDigest(value: unknown): value is string | null {
  return value === null || (typeof value === 'string' && /^[a-f0-9]{64}$/.test(value));
}

/** Strictly validate persisted recovery metadata before trusting its operation identity. */
function readHostedRevertPending(
  row: Record<string, unknown> | undefined,
): HostedRevertPending | undefined {
  const raw = row?.[HOSTED_REVERT_PENDING_FIELD];
  if (raw === undefined) return undefined;
  try {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new Error('not an object');
    const value = raw as Record<string, unknown>;
    const allowed = new Set([
      'version', 'source', 'operationId', 'managedCredentialSha256',
      'releaseCredentialSha256', 'platformUnbindConfirmed',
    ]);
    if (Object.keys(value).some(key => !allowed.has(key)) || value.version !== 1
      || typeof value.platformUnbindConfirmed !== 'boolean'
      || !validCredentialDigest(value.managedCredentialSha256)
      || !validCredentialDigest(value.releaseCredentialSha256)) throw new Error('invalid marker');
    if (value.operationId !== null && (typeof value.operationId !== 'string'
      || !/^hosted-revert-direct-[A-Za-z0-9_-]{43}$/.test(value.operationId))) throw new Error('invalid operationId');
    if (value.platformUnbindConfirmed && value.operationId === null) throw new Error('missing confirmed operationId');
    const sourceRaw = value.source;
    if (!sourceRaw || typeof sourceRaw !== 'object' || Array.isArray(sourceRaw)) throw new Error('invalid source');
    const sourceRecord = sourceRaw as Record<string, unknown>;
    if (Object.keys(sourceRecord).some(key => !['platformUrl', 'hostedBotId', 'credentialRef'].includes(key))) {
      throw new Error('unknown source field');
    }
    const source = existingHostedPlatform({
      larkTransport: { mode: 'hosted', ...sourceRecord },
    });
    if (!source) throw new Error('invalid hosted source');
    return {
      version: 1,
      source,
      operationId: value.operationId as string | null,
      managedCredentialSha256: value.managedCredentialSha256,
      releaseCredentialSha256: value.releaseCredentialSha256,
      platformUnbindConfirmed: value.platformUnbindConfirmed,
    };
  } catch {
    throw new HostedEnrollmentError(
      'enrollment_conflict',
      '直连恢复标记无效，已拒绝继续；请检查该 Bot 的配置与平台状态',
      409,
    );
  }
}

export class HostedEnrollmentService {
  private readonly inFlight = new Map<string, Promise<unknown>>();
  private readonly readBinding: (platformUrl: string) => PlatformBinding | null;
  private readonly exchange: (binding: PlatformBinding, request: HostedBotEnrollmentRequest) => Promise<ExchangeResult>;
  private readonly runConfigMutation: <T>(mutation: () => Promise<T>) => Promise<T>;
  private readonly log: (message: string, extra?: Record<string, unknown>) => void;

  constructor(private readonly options: HostedEnrollmentServiceOptions) {
    this.readBinding = options.readBinding ?? readPlatformBindingByUrl;
    this.exchange = options.exchange ?? ((selected, request) =>
      exchangeHostedEnrollmentCode(selected, request.enrollmentCode));
    this.log = options.log ?? ((message, extra) => console.warn(message, extra ?? {}));
    this.runConfigMutation = options.runConfigMutation ?? (<T>(mutation: () => Promise<T>) => runDurableConfigMutation({
      scope: 'bots', path: options.botsJsonPath, mutation,
    }));
  }

  apply(raw: unknown, local: HostedEnrollmentLocalOptions = {}): Promise<HostedBotEnrollmentResult> {
    const request = parseHostedBotEnrollmentRequest(raw);
    return this.serialize(request.appId, () => this.withAppOperationLock(
      request.appId,
      () => this.applySerialized(request, local),
    ));
  }

  revertToDirect(raw: unknown): Promise<HostedBotRevertDirectResult> {
    const request = parseHostedBotRevertDirectRequest(raw);
    return this.serialize(request.appId, () => this.withAppOperationLock(
      request.appId,
      () => this.revertToDirectSerialized(request),
    ));
  }

  /** Cross-process per-app transaction: credential + config + lifecycle are one owner. */
  private withAppOperationLock<T>(appId: string, operation: () => Promise<T>): Promise<T> {
    // Validate the absolute config path without creating/chmodding a credential
    // directory before enrollment's authorization checks.
    credentialPath(this.options.botsJsonPath, appId);
    const identity = createHash('sha256').update(appId).digest('hex').slice(0, 24);
    const target = `${this.options.botsJsonPath}.hosted-${identity}.operation`;
    return withFileLock(target, operation, { maxWaitMs: 240_000 });
  }

  private serialize<T>(appId: string, operation: () => Promise<T>): Promise<T> {
    const previous: Promise<unknown> = this.inFlight.get(appId) ?? Promise.resolve();
    const flight = previous.catch(() => undefined).then(operation);
    this.inFlight.set(appId, flight);
    return flight.finally(() => {
      if (this.inFlight.get(appId) === flight) this.inFlight.delete(appId);
    });
  }

  private async applySerialized(
    request: HostedBotEnrollmentRequest,
    local: HostedEnrollmentLocalOptions,
  ): Promise<HostedBotEnrollmentResult> {
    const binding = this.readBinding(request.platformUrl);
    if (!binding || binding.platformUrl !== request.platformUrl) {
      throw new HostedEnrollmentError('platform_not_bound', '本机未绑定该平台，请先执行 botmux bind <平台地址>', 403);
    }
    const credentialRef = credentialPath(this.options.botsJsonPath, request.appId);
    const transport: LarkTransportConfig = {
      mode: 'hosted', platformUrl: request.platformUrl, hostedBotId: request.hostedBotId, credentialRef,
    };
    const initialRows = this.readCurrentRows();
    const initialRow = initialRows.find(
      row => row && typeof row === 'object' && !Array.isArray(row)
        && (row as Record<string, unknown>).larkAppId === request.appId,
    ) as Record<string, unknown> | undefined;
    const initialTransport = initialRow?.larkTransport;
    const previousHostedPlatform = existingHostedPlatform(initialRow);
    const differentOrigin = previousHostedPlatform?.platformUrl !== undefined
      && previousHostedPlatform.platformUrl !== request.platformUrl;
    if (differentOrigin || !this.isAlreadyApplied(request, credentialRef)) {
      local.beforeCommit?.();
      try {
        // The parser is the single config validator for this new transport object.
        parseLarkTransportConfig(transport, 'hosted enrollment');
        prepareHostedEnrollmentMutation(initialRows, request, local, transport);
      } catch (error) {
        throw publicError(error);
      }
    }
    let samePlatformAlias: SamePlatformAliasProof | null = null;
    let previousPlatformReleased: string | undefined;
    if (previousHostedPlatform && differentOrigin) {
      // A read-only alias proof still honors cooperative cancellation before I/O.
      local.beforeCommit?.();
      samePlatformAlias = await this.verifySamePlatformAlias(request, previousHostedPlatform, binding);
      if (!samePlatformAlias) {
        previousPlatformReleased = await this.releasePreviousPlatform(request, previousHostedPlatform, credentialRef)
          ? previousHostedPlatform.platformUrl
          : undefined;
      }
    }
    const crossPlatformOverride = differentOrigin && !samePlatformAlias;
    try {
      if (crossPlatformOverride) {
        this.assertEnrollmentTransportUnchanged(
          initialTransport,
          this.currentRow(request.appId),
          request,
          previousHostedPlatform,
        );
      }
      local.beforeCommit?.();
    } catch (error) {
      if (previousPlatformReleased
        && !(error instanceof HostedEnrollmentError && error.code === 'enrollment_conflict')) {
        throw this.crossPlatformHandoffIncomplete(
          previousPlatformReleased,
          '旧平台已解绑，但切换在换码前中止；本地保留原配置与凭据，请重新执行接入以完成切换',
          409,
        );
      }
      throw error;
    }
    if (this.isAlreadyApplied(request, credentialRef)) {
      local.onCommitted?.();
      const row = this.currentRow(request.appId);
      const activationPending = row?.activationPending === true;
      const running = this.options.isRunning(request.appId);
      try {
        // An identical redelivery (the platform retries apply after a lost
        // response) must not cycle a healthy bot: the first apply already
        // committed this exact transport and started it. Reconcile only a
        // stopped bot; activation-pending rows are owned by the permission
        // activation reconciliation and must not be started here.
        if (!activationPending && !running) {
          const started = await this.options.startBot(request.appId);
          if (!started.ok) throw new Error('start failed');
        }
      } catch {
        throw new HostedEnrollmentError('lifecycle_failed', '托管配置已存在，但单 Bot 启动未确认成功', 500);
      }
      return {
        ok: true, appId: request.appId, hostedBotId: request.hostedBotId,
        transportMode: 'hosted', restarted: false,
      };
    }
    if (!previousPlatformReleased) {
      try {
        readSecureHostFileSync(credentialRef);
      } catch {
        throw new HostedEnrollmentError('credential_write_failed', '现有托管凭证文件不安全，已拒绝覆盖', 500);
      }
    }
    let exchanged: ExchangeResult;
    try {
      if (samePlatformAlias) this.assertSamePlatformAliasCurrent(samePlatformAlias);
      exchanged = await this.exchange(binding, request);
      if ((exchanged.hostedBotId !== undefined && exchanged.hostedBotId !== request.hostedBotId)
        || (exchanged.appId !== undefined && exchanged.appId !== request.appId)
        || (exchanged.machineId !== undefined && exchanged.machineId !== binding.machineId)
        || (exchanged.generation !== undefined && !hostedFenceEquals(exchanged.generation, request.generation))
        || (exchanged.incarnation !== undefined && !hostedFenceEquals(exchanged.incarnation, request.incarnation))) {
        throw new HostedEnrollmentError('invalid_enrollment_response', '平台托管凭证与请求身份不一致', 502);
      }
      if (samePlatformAlias) this.assertSamePlatformAliasCurrent(samePlatformAlias);
      local.beforeCommit?.();
    } catch (error) {
      if (previousPlatformReleased) {
        throw this.crossPlatformHandoffIncomplete(
          previousPlatformReleased,
          '旧平台已解绑，但新平台换码未完成；本地保留原配置与凭据，请重新获取接入码并继续完成切换',
          409,
        );
      }
      throw error;
    }
    const credential = normalizeHostedCredential({
      hbt: exchanged.hbt,
      hostedBotId: request.hostedBotId,
      generation: request.generation,
      incarnation: request.incarnation,
    });
    normalizeHostedGenerationState(credential);
    let previousCredential: string | null;
    try {
      previousCredential = readSecureHostFileSync(credentialRef);
    } catch {
      const unsafe = new HostedEnrollmentError('credential_write_failed', '现有托管凭证文件不安全，已拒绝覆盖', 500);
      if (previousPlatformReleased) {
        throw this.crossPlatformHandoffIncomplete(
          previousPlatformReleased,
          '旧平台已解绑，但本地旧凭证安全校验未通过、新凭证未写入；请检查凭证文件后重新执行接入',
          500,
        );
      }
      throw unsafe;
    }
    const stagedCredential = `${JSON.stringify(credential)}\n`;
    try {
      writeCredential(credentialRef, stagedCredential);
    } catch {
      if (!previousPlatformReleased) throw new HostedEnrollmentError(
        'credential_write_failed', '托管凭证无法按 0600 原子写入', 500);
      // The old origin is already released, so never leave the caller with a
      // raw local write error that hides the handoff. Restore the prior
      // credential best-effort and report whether that restore was confirmed.
      let restoreFailed = false;
      try {
        restoreCredential(credentialRef, previousCredential, stagedCredential);
      } catch {
        restoreFailed = true;
      }
      throw this.crossPlatformHandoffIncomplete(
        previousPlatformReleased,
        restoreFailed
          ? '旧平台已解绑，新凭证写入失败且旧凭证恢复未确认；请检查凭证文件后继续完成切换'
          : '旧平台已解绑，新凭证写入失败，已保留原凭证；请重新执行接入以完成切换',
        restoreFailed ? 500 : 409,
      );
    }

    let previousRecord: Record<string, unknown> | null | undefined;
    let committedRecord: Record<string, unknown> | undefined;
    let created = false;
    let activationPending = false;
    // The parser is the single config validator for this new transport object.
    parseLarkTransportConfig(transport, 'hosted enrollment');

    const mutate = async () => this.runConfigMutation(async () => {
      const result = mutateBotsJsonAtomic(this.options.botsJsonPath, previous => {
      local.beforeCommit?.();
      if (samePlatformAlias) this.assertSamePlatformAliasCurrent(samePlatformAlias);
      const index = previous.findIndex(
        entry => entry && typeof entry === 'object' && !Array.isArray(entry)
          && (entry as Record<string, unknown>).larkAppId === request.appId,
      );
      const existing = index >= 0 ? previous[index] as Record<string, unknown> : undefined;
      this.assertEnrollmentTransportUnchanged(initialTransport, existing, request, previousHostedPlatform);
      const prepared = prepareHostedEnrollmentMutation(previous, request, local, transport);
      previousRecord = prepared.previousRecord;
      created = prepared.created;
      activationPending = prepared.activationPending;
      committedRecord = prepared.nextRecord;
      return { bots: prepared.next, result: undefined };
      });
      // Commit before the durable coordinator's first post-rename await. This
      // closes the cancellation window without treating another writer's drifted
      // appId row as our own commit.
      local.onCommitted?.();
      return result;
    });

    try {
      await mutate();
    } catch (error) {
      const cancelled = isCancellationError(error);
      const sourceConflict = error instanceof HostedEnrollmentError
        && (error.code === 'enrollment_conflict' || error.code === 'hosted_on_other_platform');
      // A durable coordinator can lose the post-rename ACK. Reconcile the exact
      // row before rolling back; otherwise a retry would consume another code.
      const committed = committedRecord && this.currentRow(request.appId);
      if (!committedRecord || !samePersistedSnapshot(committedRecord, committed)) {
        let restoreFailed = false;
        try { restoreCredential(credentialRef, previousCredential, stagedCredential); } catch { restoreFailed = true; }
        if (restoreFailed) {
          if (previousPlatformReleased) {
            throw this.crossPlatformHandoffIncomplete(
              previousPlatformReleased,
              '旧平台已解绑，新平台配置写入失败，且旧凭据恢复未确认；请检查凭证文件后继续完成切换',
              500,
            );
          }
          throw new HostedEnrollmentError(
            'rollback_failed',
            '托管配置写入失败，且旧托管凭证恢复也未确认成功；请检查该 Bot 的凭证与配置',
            500,
          );
        }
        if (previousPlatformReleased && !sourceConflict) {
          throw this.crossPlatformHandoffIncomplete(
            previousPlatformReleased,
            '旧平台已解绑，但新平台配置尚未提交；本地保留原配置与凭据，请重新执行接入以完成切换',
            409,
          );
        }
        // Clean the staged credential, but preserve the cooperative-cancel
        // identity so the manager treats it as a cancel rather than a 500.
        if (cancelled) throw error;
        throw publicError(error);
      }
      if (cancelled) {
        if (previousPlatformReleased) {
          throw this.crossPlatformHandoffIncomplete(
            previousPlatformReleased,
            '旧平台已解绑，新平台配置与凭据已落盘，但启动 reconciliation 尚未完成；请重试完成切换',
            409,
          );
        }
        throw error;
      }
    }

    const wasRunning = this.options.isRunning(request.appId);
    try {
      if (!activationPending) {
        if (wasRunning) {
          const stopped = await this.options.stopBot(request.appId);
          if (!stopped.ok) throw new Error('stop failed');
        }
        const started = await this.options.startBot(request.appId);
        if (!started.ok) throw new Error('start failed');
      }
    } catch {
      if (previousPlatformReleased) {
        let stopFailed = false;
        // Never restore the released old origin. Keep the committed new row and
        // credential so an identical retry can reconcile startup without a new code.
        try {
          const stopped = await this.options.stopBot(request.appId);
          if (!stopped.ok) stopFailed = true;
        } catch { stopFailed = true; }
        throw this.crossPlatformHandoffIncomplete(
          previousPlatformReleased,
          stopFailed
            ? '旧平台已解绑，新平台配置与凭据已保留，但新 Bot 启动及停止状态均未确认；请检查进程后重试完成切换'
            : '旧平台已解绑，新平台配置与凭据已保留，但启动未确认成功；请重试完成切换，不会回滚到已解绑平台',
          500,
        );
      }
      let rollbackFailed = false;
      // Stop an uncertain partial start before restoring direct credentials.
      try {
        const stopped = await this.options.stopBot(request.appId);
        if (!stopped.ok) rollbackFailed = true;
      } catch { rollbackFailed = true; }
      try {
        await this.rollbackConfig(request.appId, committedRecord!, previousRecord ?? null, created);
        restoreCredential(credentialRef, previousCredential, stagedCredential);
      } catch {
        rollbackFailed = true;
      }
      if (wasRunning) {
        try {
          const restored = await this.options.startBot(request.appId);
          if (!restored.ok) rollbackFailed = true;
        } catch { rollbackFailed = true; }
      }
      throw new HostedEnrollmentError(
        rollbackFailed ? 'rollback_failed' : 'lifecycle_failed',
        rollbackFailed ? '托管启动失败且自动回滚未完全确认，请检查该 Bot 配置与进程状态' : '托管启动失败，已回滚原配置',
        500,
      );
    }
    return {
      ok: true,
      appId: request.appId,
      hostedBotId: request.hostedBotId,
      transportMode: 'hosted',
      restarted: wasRunning && !activationPending,
    };
  }

  private async revertToDirectSerialized(
    request: HostedBotRevertDirectRequest,
  ): Promise<HostedBotRevertDirectResult> {
    const { appId, appSecret } = request;
    const initialRow = this.currentRow(appId);
    if (!initialRow) {
      throw new HostedEnrollmentError('bot_not_found', '目标 Bot 不存在，未修改本机配置', 404);
    }
    const pending = readHostedRevertPending(initialRow);
    const initialHosted = existingHostedPlatform(initialRow);
    if (pending && initialHosted) {
      throw new HostedEnrollmentError('enrollment_conflict', '托管配置不能同时携带直连恢复标记', 409);
    }
    if (!pending && !initialHosted) {
      throw new HostedEnrollmentError('bot_not_hosted', '目标 Bot 当前不是平台托管模式，未修改本机配置', 409);
    }
    if (pending && (!isDirectRevertRow(initialRow) || initialRow.clientAssertion !== undefined
      || typeof initialRow.larkAppSecret !== 'string')) {
      throw new HostedEnrollmentError('enrollment_conflict', '直连恢复标记与当前配置不一致', 409);
    }
    if (hasActivationConflict(initialRow)) {
      throw new HostedEnrollmentError('enrollment_conflict', '目标 Bot 正在进行其它激活变更，请完成后重试', 409);
    }

    // Only the managed leaf is a deletion target. The selected (possibly custom)
    // credential is still hashed into operationId so remote idempotency cannot
    // confuse two credential incarnations of the same hostedBotId.
    const managedCredentialRef = credentialPath(this.options.botsJsonPath, appId);
    const managedCredential = this.readRevertCredential(managedCredentialRef);
    const source = pending?.source ?? initialHosted!;
    const releaseCredentialRef = source.credentialRef ?? managedCredentialRef;
    const releaseCredential = releaseCredentialRef === managedCredentialRef
      ? managedCredential : this.readRevertCredential(releaseCredentialRef);
    const managedSha256 = credentialSha256(managedCredential);
    const releaseSha256 = credentialSha256(releaseCredential);
    const expectedManagedSha256 = pending?.managedCredentialSha256 ?? managedSha256;
    const expectedReleaseSha256 = pending?.releaseCredentialSha256 ?? releaseSha256;
    if (!credentialDigestMatches(managedSha256, expectedManagedSha256)
      || !credentialDigestMatches(releaseSha256, expectedReleaseSha256)) {
      throw new HostedEnrollmentError(
        'enrollment_conflict',
        '恢复标记对应的凭据代次已变化，已保留新值并中止本次操作',
        409,
      );
    }
    const brand = initialRow.brand === 'lark' ? 'lark' : 'feishu';
    const openApiBaseUrl = typeof initialRow.openApiBaseUrl === 'string'
      ? initialRow.openApiBaseUrl : undefined;

    // Validate directly against Lark before either a remote release retry or a
    // local write. Fixed public errors never reflect the submitted secret.
    let validation: Awaited<ReturnType<typeof validateCredentials>>;
    try {
      validation = await (this.options.validateDirectCredentials ?? validateCredentials)(
        appId,
        appSecret,
        brand,
        { openApiBaseUrl, budgetMs: 10_000 },
      );
    } catch {
      throw new HostedEnrollmentError(
        'revert_secret_validation_failed',
        'App Secret 校验请求未确认成功，请稍后重试；当前配置未修改',
        502,
      );
    }
    if (!validation.ok) {
      if (validation.error === 'invalid_credentials') {
        throw new HostedEnrollmentError(
          'revert_invalid_app_secret',
          'App Secret 校验未通过，请从对应的飞书 / Lark 开放平台复制后重试；当前配置未修改',
          400,
        );
      }
      throw new HostedEnrollmentError(
        'revert_secret_validation_failed',
        validation.error === 'network'
          ? '暂时无法连接飞书开放平台校验 App Secret，请稍后重试；当前配置未修改'
          : '飞书开放平台未确认 App Secret 有效，请核对应用状态后重试；当前配置未修改',
        validation.error === 'network' ? 502 : 400,
      );
    }

    // Validation is a network wait. Recheck every validation/mode field and both
    // credential generations before the irreversible remote release.
    this.assertRevertSourceUnchanged(initialRow, this.currentRow(appId));
    this.assertRevertCredentialsUnchanged(
      managedCredentialRef,
      expectedManagedSha256,
      releaseCredentialRef,
      expectedReleaseSha256,
    );
    const release = pending?.platformUnbindConfirmed
      ? { confirmed: true, operationId: pending.operationId }
      : await this.releaseHostedForRevert(
        request,
        source,
        releaseCredential,
        pending?.operationId ?? undefined,
      );
    const nextPending: HostedRevertPending = {
      version: 1,
      source: {
        ...source,
        ...(release.hostedBotId ? { hostedBotId: release.hostedBotId } : {}),
      },
      operationId: release.operationId,
      managedCredentialSha256: expectedManagedSha256,
      releaseCredentialSha256: expectedReleaseSha256,
      platformUnbindConfirmed: release.confirmed,
    };

    let committedRecord: Record<string, unknown> | undefined;
    try {
      await this.runConfigMutation(async () => mutateBotsJsonAtomic(this.options.botsJsonPath, rows => {
        const index = rows.findIndex(entry => entry?.larkAppId === appId);
        const existing = index >= 0 ? rows[index] as Record<string, unknown> : undefined;
        this.assertRevertSourceUnchanged(initialRow, existing);
        this.assertRevertCredentialsUnchanged(
          managedCredentialRef,
          expectedManagedSha256,
          releaseCredentialRef,
          expectedReleaseSha256,
        );
        const nextRecord: Record<string, unknown> = {
          ...existing!,
          larkAppId: appId,
          larkAppSecret: appSecret,
          [HOSTED_REVERT_PENDING_FIELD]: nextPending,
        };
        delete nextRecord.larkTransport;
        // This flow explicitly returns to App Secret authentication. Leaving a
        // hand-edited clientAssertion behind would silently take precedence.
        delete nextRecord.clientAssertion;
        const next = [...rows];
        next[index] = nextRecord;
        assertUniqueBotProcessNames(next);
        parseBotConfigsFromText(JSON.stringify(next));
        committedRecord = nextRecord;
        return { bots: next, result: undefined };
      }));
    } catch (error) {
      // A durable coordinator can lose the ACK after rename. Adopt only the same
      // direct operation and pending generation; unrelated same-row edits are OK.
      const reconciled = committedRecord
        ? this.reconcileDriftedRevertCommit(appId, appSecret, committedRecord)
        : undefined;
      if (reconciled) committedRecord = reconciled;
      else {
        // A validation-only drift must not strand the released hosted row as the
        // authoritative state. Persist (but do not start) a retryable direct
        // pending row when the hosted identity and credential generation still
        // match. A genuinely newer hosted enrollment is left untouched.
        try {
          await this.persistDirectPendingAfterReleaseFailure(
            appId,
            appSecret,
            nextPending,
            source,
            managedCredentialRef,
            expectedManagedSha256,
            releaseCredentialRef,
            expectedReleaseSha256,
          );
        } catch { /* preserve the latest row; the original error remains authoritative */ }
        const stopConfirmed = await this.stopUncertainRevertProcess(appId);
        throw this.revertDirectFailure(
          source,
          release.confirmed,
          '直连配置提交未确认',
          error,
          stopConfirmed,
        );
      }
    }

    try {
      removeCredentialForRevert(managedCredentialRef, expectedManagedSha256);
    } catch (error) {
      const stopConfirmed = await this.stopUncertainRevertProcess(appId);
      throw this.revertDirectFailure(
        source,
        release.confirmed,
        '托管凭据条件删除未确认',
        error,
        stopConfirmed,
      );
    }

    // Re-read liveness for result reporting, but never let that stale-able sample
    // skip the stop: direct recovery always requires a fresh start incarnation.
    const runningBeforeCycle = this.options.isRunning(appId);
    let peerCompleted = false;
    try {
      this.assertCommittedRevertRowCurrent(this.currentRow(appId), appSecret, nextPending);
      const stopped = await this.options.stopBot(appId);
      if (!stopped.ok) throw new Error('stop failed');
      const started = await this.options.startBot(appId, { requireFreshIncarnation: true });
      // A hosted process may become visible after the liveness sample. Only a
      // fresh start acknowledgment proves start-bot did not take its
      // already-online shortcut and leave that old incarnation untouched.
      if (!started.ok || started.freshIncarnation !== true) throw new Error('fresh direct start not confirmed');
      this.assertCommittedRevertRowCurrent(this.currentRow(appId), appSecret, nextPending);
    } catch (error) {
      // A peer may have completed the same direct pending operation and removed
      // its marker before our post-start assertion. Never stop that healthy peer.
      if (this.options.isRunning(appId) && this.isClearedRevertRow(this.currentRow(appId), appSecret)) {
        peerCompleted = true;
      } else {
        const stopConfirmed = await this.stopUncertainRevertProcess(appId);
        throw this.revertDirectFailure(
          source,
          release.confirmed,
          '直连进程启停未确认成功',
          error,
          stopConfirmed,
        );
      }
    }

    // Only a confirmed direct start may retire the recovery marker. If this
    // commit loses its ACK, a direct row without the marker proves it completed;
    // a surviving marker remains retryable without repeating a confirmed unbind.
    if (!peerCompleted) {
      try {
        await this.clearHostedRevertPending(appId, appSecret, nextPending);
      } catch (error) {
        const current = this.currentRow(appId);
        if (!this.isClearedRevertRow(current, appSecret)) {
          throw new HostedEnrollmentError(
            'cross_platform_handoff_incomplete',
            `直连进程已启动，但恢复标记清理未确认；请按当前直连状态重试完成清理（${error instanceof HostedEnrollmentError ? error.code : 'config_write_failed'}）`,
            500,
            source.platformUrl,
          );
        }
      }
    }

    return {
      ok: true,
      appId,
      transportMode: 'direct',
      restarted: runningBeforeCycle,
      platformUnbindConfirmed: release.confirmed,
    };
  }

  private reconcileDriftedRevertCommit(
    appId: string,
    appSecret: string,
    committed: Record<string, unknown>,
  ): Record<string, unknown> | undefined {
    const latest = this.currentRow(appId);
    if (!latest) return undefined;
    if (samePersistedSnapshot(committed, latest)) return latest;
    try {
      const pending = readHostedRevertPending(committed);
      if (!pending) return undefined;
      this.assertCommittedRevertRowCurrent(latest, appSecret, pending);
      return latest;
    } catch {
      return undefined;
    }
  }

  private readRevertCredential(path: string): string | null {
    try {
      return readSecureHostFileSync(path);
    } catch {
      throw new HostedEnrollmentError(
        'credential_write_failed',
        '现有托管凭据文件不安全，已拒绝切回直连',
        500,
      );
    }
  }

  private assertRevertSourceUnchanged(
    initialRow: Record<string, unknown>,
    currentRow: Record<string, unknown> | undefined,
  ): void {
    if (!currentRow) {
      throw new HostedEnrollmentError('enrollment_conflict', '目标 Bot 在操作期间被移除，本次操作已中止', 409);
    }
    const pending = readHostedRevertPending(initialRow);
    if (pending) {
      if (!isDirectRevertRow(currentRow) || currentRow.clientAssertion !== undefined
        || currentRow.larkAppSecret !== initialRow.larkAppSecret
        || !samePersistedSnapshot(pending, readHostedRevertPending(currentRow))) {
        throw new HostedEnrollmentError(
          'enrollment_conflict',
          '直连恢复标记或直连配置在操作期间已变化，本次操作已中止',
          409,
        );
      }
    } else if (!samePersistedSnapshot(initialRow.larkTransport, currentRow.larkTransport)
      || readHostedRevertPending(currentRow) !== undefined) {
      throw new HostedEnrollmentError(
        'enrollment_conflict',
        '目标 Bot 的托管配置在操作期间已变化，本次操作已中止；请按最新状态重试',
        409,
      );
    }
    const validationIdentity = (row: Record<string, unknown>) => ({
      brand: row.brand === 'lark' ? 'lark' : 'feishu',
      openApiBaseUrl: typeof row.openApiBaseUrl === 'string' ? row.openApiBaseUrl : null,
    });
    if (!samePersistedSnapshot(validationIdentity(initialRow), validationIdentity(currentRow))) {
      throw new HostedEnrollmentError(
        'enrollment_conflict',
        '目标 Bot 的品牌或 OpenAPI 地址在验票期间已变化，请按最新配置重新验票',
        409,
      );
    }
    if (hasActivationConflict(currentRow)) {
      throw new HostedEnrollmentError(
        'enrollment_conflict',
        '目标 Bot 在操作期间开始了其它激活变更，本次操作已中止',
        409,
      );
    }
  }

  private assertRevertCredentialsUnchanged(
    managedCredentialRef: string,
    expectedManagedSha256: string | null,
    releaseCredentialRef: string,
    expectedReleaseSha256: string | null,
  ): void {
    const managedSha256 = credentialSha256(this.readRevertCredential(managedCredentialRef));
    const releaseSha256 = releaseCredentialRef === managedCredentialRef
      ? managedSha256 : credentialSha256(this.readRevertCredential(releaseCredentialRef));
    if (!credentialDigestMatches(managedSha256, expectedManagedSha256)
      || !credentialDigestMatches(releaseSha256, expectedReleaseSha256)) {
      throw new HostedEnrollmentError(
        'enrollment_conflict',
        '目标 Bot 的托管凭据在操作期间已变化，已保留新代次并中止本次操作',
        409,
      );
    }
  }

  private assertCommittedRevertRowCurrent(
    row: Record<string, unknown> | undefined,
    appSecret: string,
    pending: HostedRevertPending,
  ): void {
    if (!row || !isDirectRevertRow(row) || row.clientAssertion !== undefined
      || row.larkAppSecret !== appSecret
      || !samePersistedSnapshot(pending, readHostedRevertPending(row))
      || hasActivationConflict(row)) {
      throw new HostedEnrollmentError(
        'enrollment_conflict',
        '直连 pending 配置已被其它操作修改，已保留最新配置并中止本次操作',
        409,
      );
    }
  }

  private isClearedRevertRow(
    row: Record<string, unknown> | undefined,
    appSecret: string,
  ): boolean {
    return !!row && isDirectRevertRow(row) && row.clientAssertion === undefined
      && row.larkAppSecret === appSecret
      && readHostedRevertPending(row) === undefined
      && !hasActivationConflict(row);
  }

  private async clearHostedRevertPending(
    appId: string,
    appSecret: string,
    pending: HostedRevertPending,
  ): Promise<void> {
    await this.runConfigMutation(async () => mutateBotsJsonAtomic(this.options.botsJsonPath, rows => {
      const index = rows.findIndex(entry => entry?.larkAppId === appId);
      const existing = index >= 0 ? rows[index] as Record<string, unknown> : undefined;
      this.assertCommittedRevertRowCurrent(existing, appSecret, pending);
      const nextRecord = { ...existing! };
      delete nextRecord[HOSTED_REVERT_PENDING_FIELD];
      const next = [...rows];
      next[index] = nextRecord;
      parseBotConfigsFromText(JSON.stringify(next));
      return { bots: next, result: undefined };
    }));
  }

  private async stopUncertainRevertProcess(appId: string): Promise<boolean> {
    try {
      return (await this.options.stopBot(appId)).ok;
    } catch {
      return false;
    }
  }

  private revertDirectFailure(
    source: ExistingHostedPlatform,
    platformUnbindConfirmed: boolean,
    stage: string,
    error: unknown,
    stopConfirmed: boolean,
  ): HostedEnrollmentError {
    const release = platformUnbindConfirmed ? '平台托管已解绑' : '平台解绑仍未确认';
    const stopped = stopConfirmed ? '已停止不确定进程' : '停止不确定进程也未确认成功';
    const suffix = `${release}；保留当前磁盘配置与凭据，未恢复旧托管状态；${stopped}`;
    if (error instanceof HostedEnrollmentError && error.code === 'enrollment_conflict') {
      return new HostedEnrollmentError(
        'enrollment_conflict',
        `${stage}：${error.message}；${suffix}`,
        409,
        source.platformUrl,
      );
    }
    return new HostedEnrollmentError(
      'cross_platform_handoff_incomplete',
      `${stage}；${suffix}。请按当前状态重试完成直连恢复`,
      500,
      source.platformUrl,
    );
  }

  private async persistDirectPendingAfterReleaseFailure(
    appId: string,
    appSecret: string,
    pending: HostedRevertPending,
    originalSource: ExistingHostedPlatform,
    managedCredentialRef: string,
    expectedManagedSha256: string | null,
    releaseCredentialRef: string,
    expectedReleaseSha256: string | null,
  ): Promise<void> {
    try {
      await this.runConfigMutation(async () => mutateBotsJsonAtomic(this.options.botsJsonPath, rows => {
        const index = rows.findIndex(entry => entry?.larkAppId === appId);
        const existing = index >= 0 ? rows[index] as Record<string, unknown> : undefined;
        const latestHosted = existingHostedPlatform(existing);
        if (!existing || !latestHosted
          || !samePersistedSnapshot(latestHosted, originalSource)
          || readHostedRevertPending(existing) !== undefined
          || hasActivationConflict(existing)) {
          throw new HostedEnrollmentError(
            'enrollment_conflict',
            '托管身份已切换到其它操作，未覆盖其最新配置',
            409,
          );
        }
        this.assertRevertCredentialsUnchanged(
          managedCredentialRef,
          expectedManagedSha256,
          releaseCredentialRef,
          expectedReleaseSha256,
        );
        const nextRecord: Record<string, unknown> = {
          ...existing,
          larkAppId: appId,
          larkAppSecret: appSecret,
          [HOSTED_REVERT_PENDING_FIELD]: pending,
        };
        delete nextRecord.larkTransport;
        delete nextRecord.clientAssertion;
        const next = [...rows];
        next[index] = nextRecord;
        parseBotConfigsFromText(JSON.stringify(next));
        return { bots: next, result: undefined };
      }));
    } catch (error) {
      // The recovery write itself can lose its post-rename ACK.
      const current = this.currentRow(appId);
      try {
        this.assertCommittedRevertRowCurrent(current, appSecret, pending);
        return;
      } catch {
        throw error;
      }
    }
  }

  private async releaseHostedForRevert(
    request: HostedBotRevertDirectRequest,
    hosted: ExistingHostedPlatform,
    credentialSnapshot: string | null,
    existingOperationId?: string,
  ): Promise<{ confirmed: boolean; operationId: string | null; hostedBotId?: string }> {
    let operationId = existingOperationId ?? null;
    let resolvedHostedBotId = hosted.hostedBotId;
    const fail = (
      reason: string,
      message: string,
      statusCode: 409 | 502,
    ): { confirmed: false; operationId: string | null; hostedBotId?: string } => {
      if (request.forceLocal !== true) {
        throw new HostedEnrollmentError(
          'revert_platform_unbind_failed',
          `${message}；当前配置未修改。请稍后重试，或显式勾选强制仅在本地切回直连`,
          statusCode,
          hosted.platformUrl,
        );
      }
      // Never include an upstream response/error object: it can reflect bearer
      // tokens, hosted credentials or the newly submitted direct secret.
      this.log('[hosted-enrollment] 平台解绑未确认，按 forceLocal 继续切回本地直连', {
        appId: request.appId,
        platformUrl: hosted.platformUrl,
        reason,
      });
      return { confirmed: false, operationId, hostedBotId: resolvedHostedBotId };
    };

    const binding = this.readBinding(hosted.platformUrl);
    if (!binding || binding.platformUrl !== hosted.platformUrl) {
      return fail('platform_not_bound', '本机未绑定原托管平台，无法确认解绑', 409);
    }
    const hostedBotId = this.previousHostedBotId(request.appId, hosted, credentialSnapshot);
    resolvedHostedBotId = hostedBotId;
    if (!hostedBotId) {
      return fail('hosted_bot_id_unavailable', '无法从本机托管配置与凭据确认 hostedBotId', 409);
    }
    const identity = { ...hosted, hostedBotId };
    operationId ??= revertDirectOperationId(request.appId, identity, credentialSnapshot);

    let response: PostJsonResult;
    try {
      response = await (this.options.unbindPost ?? postJson)(
        `${hosted.platformUrl}${HOSTED_BOT_MACHINE_UNBIND_PATH}`,
        { appId: request.appId, hostedBotId, operationId },
        {
          headers: { authorization: `Bearer ${binding.machineToken}` },
          timeoutMs: 10_000,
          freshConnection: true,
        },
      );
    } catch {
      return fail('network', '原托管平台解绑请求失败或超时', 502);
    }
    const payload = responseRecord(response.json);
    const code = typeof payload.error === 'string' ? payload.error : payload.code;
    if (typeof code === 'string' && [
      'hosted_bot_not_found', 'already_unbound', 'machine_not_bound',
    ].includes(code)) return { confirmed: true, operationId, hostedBotId };
    if (response.status >= 200 && response.status < 400) return { confirmed: true, operationId, hostedBotId };
    // A bare 404/410 is ambiguous between a missing record and an old router
    // without this endpoint. Only an explicit not-found/already-unbound payload
    // above is proof; ambiguous continuation requires forceLocal.
    return fail(`http_${response.status || 'unknown'}`, '原托管平台未确认解绑成功', 502);
  }

  private assertEnrollmentTransportUnchanged(
    initialTransport: unknown,
    currentRow: Record<string, unknown> | undefined,
    request: HostedBotEnrollmentRequest,
    initialHostedPlatform: ExistingHostedPlatform | undefined,
  ): void {
    if (initialHostedPlatform) {
      if (!samePersistedSnapshot(initialTransport, currentRow?.larkTransport)) {
        throw new HostedEnrollmentError(
          'enrollment_conflict',
          '目标 Bot 的托管平台在接入期间已变化，本次过期操作已中止；请按最新平台状态重新发起',
          409,
        );
      }
      return;
    }
    const currentHostedPlatform = existingHostedPlatform(currentRow);
    if (!currentHostedPlatform || currentHostedPlatform.platformUrl === request.platformUrl) return;
    if (request.allowCrossPlatformOverride !== true && request.forceCrossPlatformOverride !== true) {
      throw new HostedEnrollmentError(
        'hosted_on_other_platform',
        '目标 Bot 在接入期间已由其它平台托管，已拒绝覆盖新配置',
        409,
        currentHostedPlatform.platformUrl,
      );
    }
    // This request did not unbind the newly appeared origin. It must restart
    // from that origin rather than treating an allow/force flag as a blank cheque.
    throw new HostedEnrollmentError(
      'enrollment_conflict',
      '目标 Bot 在接入期间改由其它平台托管，请先按最新平台重新执行解绑',
      409,
      currentHostedPlatform.platformUrl,
    );
  }

  private crossPlatformHandoffIncomplete(
    previousPlatformUrl: string,
    message: string,
    statusCode: 409 | 500,
  ): HostedEnrollmentError {
    return new HostedEnrollmentError(
      'cross_platform_handoff_incomplete',
      message,
      statusCode,
      previousPlatformUrl,
    );
  }

  private assertCredentialPathReady(credentialRef: string): void {
    assertCredentialDirectory(dirname(credentialRef));
    try {
      // A present leaf must pass the same strict authority checks as the later
      // read; null means the file is absent and is safe to create.
      readSecureHostFileSync(credentialRef);
    } catch {
      throw new HostedEnrollmentError('credential_write_failed', '现有托管凭证文件不安全，已拒绝覆盖', 500);
    }
  }

  private previousHostedBotId(
    appId: string,
    previous: ExistingHostedPlatform,
    credentialSnapshot?: string | null,
  ): string | undefined {
    if (previous.hostedBotId) return previous.hostedBotId;
    const path = previous.credentialRef ?? credentialPath(this.options.botsJsonPath, appId);
    try {
      // Revert resolves the ID from the exact bytes hashed into operationId;
      // never re-read a newer credential between those two identities.
      const raw = credentialSnapshot !== undefined ? credentialSnapshot : readSecureHostFileSync(path);
      if (raw === null) return undefined;
      return normalizeHostedCredential(JSON.parse(raw)).hostedBotId;
    } catch {
      return undefined;
    }
  }

  /**
   * Fail closed unless the old durable binding and the new origin independently
   * prove the same two-origin platform. A forged new /api/config is insufficient
   * when the old binding never recorded that origin as its companion.
   */
  private async verifySamePlatformAlias(
    request: HostedBotEnrollmentRequest,
    previous: ExistingHostedPlatform,
    requestBinding: PlatformBinding,
  ): Promise<SamePlatformAliasProof | null> {
    const previousBinding = this.readBinding(previous.platformUrl);
    if (!previousBinding || previousBinding.platformUrl !== previous.platformUrl
      || previousBinding.machineId !== requestBinding.machineId
      || previousBinding.companionOrigins?.includes(request.platformUrl) !== true) return null;
    let response: PostJsonResult;
    try {
      response = await (this.options.configGet ?? getJson)(`${request.platformUrl}/api/config`, {
        timeoutMs: 3_000,
        freshConnection: true,
      });
    } catch {
      return null;
    }
    if (response.status < 200 || response.status >= 300) return null;
    const pair = parsePlatformOriginPair(response.json);
    if (!isVerifiedSamePlatformAlias({
      previousOrigin: previous.platformUrl,
      previousCompanionOrigins: previousBinding.companionOrigins,
      requestOrigin: request.platformUrl,
      remotePair: pair,
    })) return null;
    const proof = { previousBinding, requestBinding };
    // The config wait is a trust boundary: a human rebind or companion update
    // during it invalidates the proof instead of letting stale authority commit.
    this.assertSamePlatformAliasCurrent(proof);
    this.log('[hosted-enrollment] 同平台双域别名双向核验通过，跳过不可达旧域的远程解绑', {
      appId: request.appId,
      previousPlatformUrl: previous.platformUrl,
      nextPlatformUrl: request.platformUrl,
    });
    return proof;
  }

  private assertSamePlatformAliasCurrent(proof: SamePlatformAliasProof): void {
    const previousCurrent = this.readBinding(proof.previousBinding.platformUrl);
    const requestCurrent = this.readBinding(proof.requestBinding.platformUrl);
    if (!sameBindingAuthority(previousCurrent, proof.previousBinding)
      || !sameBindingAuthority(requestCurrent, proof.requestBinding)) {
      throw new HostedEnrollmentError(
        'enrollment_conflict',
        '平台绑定或双域伴生关系在接入期间已变化，已中止过期迁移；请按最新绑定重新发起',
        409,
        proof.previousBinding.platformUrl,
      );
    }
  }

  private async releasePreviousPlatform(
    request: HostedBotEnrollmentRequest,
    previous: ExistingHostedPlatform,
    credentialRef: string,
  ): Promise<boolean> {
    const previousPlatformUrl = previous.platformUrl;
    if (request.allowCrossPlatformOverride !== true && request.forceCrossPlatformOverride !== true) {
      throw new HostedEnrollmentError(
        'hosted_on_other_platform',
        '该 Bot 已由其它平台托管，已拒绝静默覆盖；如需切换，请显式允许跨平台覆盖',
        409,
        previousPlatformUrl,
      );
    }

    // Authorization is confirmed first: a default-deny request must return 409
    // without creating/chmodding the credential directory. Only now check the
    // local credential path so an unsafe/unwritable target fails before the
    // irreversible remote release.
    this.assertCredentialPathReady(credentialRef);

    const oldBinding = this.readBinding(previousPlatformUrl);
    if (!oldBinding || oldBinding.platformUrl !== previousPlatformUrl) {
      this.previousPlatformUnbindFailed(
        request,
        previousPlatformUrl,
        'previous_platform_not_bound',
        '旧平台未绑定本机，无法确认解绑',
        409,
      );
      return false;
    }

    const hostedBotId = this.previousHostedBotId(request.appId, previous);
    if (!hostedBotId) {
      this.previousPlatformUnbindFailed(
        request,
        previousPlatformUrl,
        'previous_platform_unbind_failed',
        '旧托管配置与凭据均无法确认 hostedBotId，未发送解绑请求',
        409,
      );
      return false;
    }
    const previousIdentity = { ...previous, hostedBotId };

    let response: PostJsonResult;
    try {
      response = await (this.options.unbindPost ?? postJson)(
        `${previousPlatformUrl}${HOSTED_BOT_MACHINE_UNBIND_PATH}`,
        {
          appId: request.appId,
          hostedBotId,
          operationId: crossPlatformOperationId(request, previousIdentity),
        },
        {
          headers: { authorization: `Bearer ${oldBinding.machineToken}` },
          timeoutMs: 10_000,
          freshConnection: true,
        },
      );
    } catch {
      this.previousPlatformUnbindFailed(
        request,
        previousPlatformUrl,
        'previous_platform_unbind_failed',
        '旧平台解绑网络请求失败',
        502,
      );
      return false;
    }
    if (response.status >= 200 && response.status < 300) return true;
    if (response.status === 404) {
      this.previousPlatformUnbindFailed(
        request,
        previousPlatformUrl,
        'previous_platform_unbind_unsupported',
        '旧平台尚未支持机器端解绑',
        409,
      );
      return false;
    }
    this.previousPlatformUnbindFailed(
      request,
      previousPlatformUrl,
      'previous_platform_unbind_failed',
      '旧平台未确认解绑成功',
      502,
    );
    return false;
  }

  private previousPlatformUnbindFailed(
    request: HostedBotEnrollmentRequest,
    previousPlatformUrl: string,
    code: 'previous_platform_not_bound' | 'previous_platform_unbind_unsupported' | 'previous_platform_unbind_failed',
    message: string,
    statusCode: 409 | 502,
  ): void {
    if (request.forceCrossPlatformOverride !== true) {
      throw new HostedEnrollmentError(code, `${message}，已中止跨平台覆盖`, statusCode, previousPlatformUrl);
    }
    // Never log the upstream error/response: it can reflect tokens or enrollment material.
    this.log('[hosted-enrollment] 旧平台解绑未确认，按 forceCrossPlatformOverride 继续切换', {
      appId: request.appId,
      previousPlatformUrl,
      nextPlatformUrl: request.platformUrl,
      reason: code,
    });
  }

  private isAlreadyApplied(request: HostedBotEnrollmentRequest, credentialRef: string): boolean {
    const row = this.currentRow(request.appId);
    const transport = row?.larkTransport as Record<string, unknown> | undefined;
    const rowBrand = row?.brand === 'lark' ? 'lark' : 'feishu';
    if (!transport || typeof transport !== 'object'
      || transport.mode !== 'hosted'
      || transport.platformUrl !== request.platformUrl
      || transport.hostedBotId !== request.hostedBotId
      || transport.credentialRef !== credentialRef
      || rowBrand !== request.brand
      || row?.[HOSTED_REVERT_PENDING_FIELD] !== undefined
      || row?.activationStarting || row?.activationDeactivating || row?.activationCommitted) return false;
    try {
      const raw = readSecureHostFileSync(credentialRef);
      if (raw === null) return false;
      const credential = normalizeHostedCredential(JSON.parse(raw));
      normalizeHostedGenerationState(credential);
      return credential.hostedBotId === request.hostedBotId
        && hostedFenceEquals(credential.generation, request.generation)
        && hostedFenceEquals(credential.incarnation, request.incarnation);
    } catch {
      return false;
    }
  }

  private readCurrentRows(): unknown[] {
    let raw: string;
    try {
      raw = readFileSync(this.options.botsJsonPath, 'utf8');
    } catch (error) {
      if ((error as NodeJS.ErrnoException)?.code === 'ENOENT') return [];
      throw new HostedEnrollmentError('config_write_failed', '托管配置读取失败', 500);
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch {
      throw new HostedEnrollmentError('config_write_failed', '托管配置读取失败', 500);
    }
    if (!Array.isArray(parsed)) {
      throw new HostedEnrollmentError('config_write_failed', '托管配置读取失败', 500);
    }
    return parsed;
  }

  private currentRow(appId: string): Record<string, unknown> | undefined {
    try {
      const parsed: unknown = JSON.parse(readFileSync(this.options.botsJsonPath, 'utf8'));
      if (!Array.isArray(parsed)) return undefined;
      return parsed.find(row => row && typeof row === 'object' && !Array.isArray(row) && row.larkAppId === appId);
    } catch {
      return undefined;
    }
  }

  private async rollbackConfig(
    appId: string,
    expected: Record<string, unknown>,
    previous: Record<string, unknown> | null,
    created: boolean,
  ): Promise<void> {
    await this.runConfigMutation(async () => mutateBotsJsonAtomic(this.options.botsJsonPath, rows => {
      const index = rows.findIndex(row => row?.larkAppId === appId);
      if (index < 0 || !samePersistedSnapshot(expected, rows[index])) {
        throw new HostedEnrollmentError('enrollment_conflict', '回滚前目标 Bot 已被其它操作修改', 409);
      }
      const next = [...rows];
      if (created || previous === null) next.splice(index, 1);
      else next[index] = previous;
      parseBotConfigsFromText(JSON.stringify(next));
      return { bots: next, result: undefined };
    }));
  }
}
