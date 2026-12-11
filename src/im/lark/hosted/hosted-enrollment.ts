/**
 * Machine-side hosted-bot enrollment.
 *
 * The one-time code and returned hbt stay inside this module's exchange/apply
 * call. Only the four runtime credential fields reach the 0600 file; bots.json
 * receives a path reference and non-secret identity, never code/hbt.
 */
import { chmodSync, lstatSync, mkdirSync, readFileSync } from 'node:fs';
import { dirname, isAbsolute, join } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { readPlatformBindingByUrl, type PlatformBinding } from '../../../platform/binding.js';
import { postJson, type PostJsonResult } from '../../../platform/platform-http.js';
import {
  readSecureHostFileSync,
  unlinkSecureHostFileSync,
  writeSecureHostFileSync,
} from '../../../platform/secure-host-file.js';
import { runDurableConfigMutation } from '../../../services/durable-config-mutation.js';
import { mutateBotsJsonAtomic } from '../../../setup/bots-store.js';
import { assertUniqueBotProcessNames, hasOwnerEntry } from '../../../setup/bot-config-editor.js';
import { parseBotConfigsFromText } from '../../../bot-registry.js';
import { normalizeOpenApiBaseUrl } from '../open-api-base-url.js';
import {
  normalizeHostedCredential,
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
  | 'rollback_failed';

export class HostedEnrollmentError extends Error {
  constructor(
    readonly code: HostedEnrollmentErrorCode,
    message: string,
    readonly statusCode = 400,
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
}

export interface HostedBotEnrollmentResult {
  ok: true;
  appId: string;
  hostedBotId: string;
  transportMode: 'hosted';
  restarted: boolean;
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
}

export interface HostedEnrollmentServiceOptions {
  botsJsonPath: string;
  readBinding?: (platformUrl: string) => PlatformBinding | null;
  exchange?: (binding: PlatformBinding, request: HostedBotEnrollmentRequest) => Promise<ExchangeResult>;
  runConfigMutation?: <T>(mutation: () => Promise<T>) => Promise<T>;
  isRunning: (appId: string) => boolean;
  stopBot: (appId: string) => Promise<LifecycleResult>;
  startBot: (appId: string) => Promise<LifecycleResult>;
}

function token(value: unknown, field: string, maxLength = HOSTED_ID_MAX_LENGTH): string {
  if (typeof value !== 'string' || !value || value.length > maxLength || /[\s\p{Cc}]/u.test(value)) {
    throw new HostedEnrollmentError('invalid_enrollment_request', `${field} 格式无效`);
  }
  return value;
}

function fence(value: unknown, field: string): number | string {
  try {
    // Reuse the runtime's positive-safe-integer grammar without accepting a
    // partial credential object or defaulting either fence.
    const normalized = normalizeHostedGenerationState({ generation: value, incarnation: value });
    return normalized[field === 'generation' ? 'generation' : 'incarnation'];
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
  ]);
  if (Object.keys(value).some(key => !allowed.has(key))) {
    throw new HostedEnrollmentError('invalid_enrollment_request', '托管接入请求包含未知字段');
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

function writeCredential(path: string, raw: string): void {
  try {
    assertCredentialDirectory(dirname(path));
    writeSecureHostFileSync(path, raw);
  } catch (error) {
    if (error instanceof HostedEnrollmentError) throw error;
    throw new HostedEnrollmentError('credential_write_failed', '托管凭证无法按 0600 原子写入', 500);
  }
}

function restoreCredential(path: string, previous: string | null): void {
  if (previous === null) {
    try {
      unlinkSecureHostFileSync(path);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    }
  } else {
    writeCredential(path, previous);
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

export class HostedEnrollmentService {
  private readonly inFlight = new Map<string, Promise<HostedBotEnrollmentResult>>();
  private readonly readBinding: (platformUrl: string) => PlatformBinding | null;
  private readonly exchange: (binding: PlatformBinding, request: HostedBotEnrollmentRequest) => Promise<ExchangeResult>;
  private readonly runConfigMutation: <T>(mutation: () => Promise<T>) => Promise<T>;

  constructor(private readonly options: HostedEnrollmentServiceOptions) {
    this.readBinding = options.readBinding ?? readPlatformBindingByUrl;
    this.exchange = options.exchange ?? ((selected, request) =>
      exchangeHostedEnrollmentCode(selected, request.enrollmentCode));
    this.runConfigMutation = options.runConfigMutation ?? (<T>(mutation: () => Promise<T>) => runDurableConfigMutation({
      scope: 'bots', path: options.botsJsonPath, mutation,
    }));
  }

  apply(raw: unknown, local: HostedEnrollmentLocalOptions = {}): Promise<HostedBotEnrollmentResult> {
    const request = parseHostedBotEnrollmentRequest(raw);
    const previous: Promise<unknown> = this.inFlight.get(request.appId) ?? Promise.resolve();
    const flight = previous.catch(() => undefined).then(() => this.applySerialized(request, local));
    this.inFlight.set(request.appId, flight);
    return flight.finally(() => {
      if (this.inFlight.get(request.appId) === flight) this.inFlight.delete(request.appId);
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
    local.beforeCommit?.();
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
    const exchanged = await this.exchange(binding, request);
    if ((exchanged.hostedBotId !== undefined && exchanged.hostedBotId !== request.hostedBotId)
      || (exchanged.appId !== undefined && exchanged.appId !== request.appId)
      || (exchanged.machineId !== undefined && exchanged.machineId !== binding.machineId)
      || (exchanged.generation !== undefined && exchanged.generation !== request.generation)
      || (exchanged.incarnation !== undefined && exchanged.incarnation !== request.incarnation)) {
      throw new HostedEnrollmentError('invalid_enrollment_response', '平台托管凭证与请求身份不一致', 502);
    }
    local.beforeCommit?.();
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
      throw new HostedEnrollmentError('credential_write_failed', '现有托管凭证文件不安全，已拒绝覆盖', 500);
    }
    writeCredential(credentialRef, `${JSON.stringify(credential)}\n`);

    let previousRecord: Record<string, unknown> | null | undefined;
    let committedRecord: Record<string, unknown> | undefined;
    let created = false;
    let activationPending = false;
    const transport: LarkTransportConfig = {
      mode: 'hosted', platformUrl: request.platformUrl, hostedBotId: request.hostedBotId, credentialRef,
    };
    // The parser is the single config validator for this new transport object.
    parseLarkTransportConfig(transport, 'hosted enrollment');

    const mutate = async () => this.runConfigMutation(async () => {
      const result = mutateBotsJsonAtomic(this.options.botsJsonPath, previous => {
      local.beforeCommit?.();
      const index = previous.findIndex(entry => entry?.larkAppId === request.appId);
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
        && (local.createBot?.allowedUsers as string[]).some(entry => /^ou_/.test(entry))) {
        throw new HostedEnrollmentError('bot_owner_required', '新无密钥 Bot 的 owner 不能使用未经目标应用验证的 open_id');
      }
      if (existing && (existing.activationStarting || existing.activationDeactivating || existing.activationCommitted)) {
        throw new HostedEnrollmentError('enrollment_conflict', '目标 Bot 正在进行其它激活变更', 409);
      }
      previousRecord = existing ? { ...existing } : null;
      created = !existing;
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
      activationPending = nextRecord.activationPending === true;
      const next = [...previous];
      if (existing) next[index] = nextRecord;
      else next.push(nextRecord);
      assertUniqueBotProcessNames(next);
      parseBotConfigsFromText(JSON.stringify(next));
      committedRecord = nextRecord;
      return { bots: next, result: undefined };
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
      // A durable coordinator can lose the post-rename ACK. Reconcile the exact
      // row before rolling back; otherwise a retry would consume another code.
      const committed = committedRecord && this.currentRow(request.appId);
      if (!committedRecord || !samePersistedSnapshot(committedRecord, committed)) {
        let restoreFailed = false;
        try { restoreCredential(credentialRef, previousCredential); } catch { restoreFailed = true; }
        if (restoreFailed) {
          throw new HostedEnrollmentError(
            'rollback_failed',
            '托管配置写入失败，且旧托管凭证恢复也未确认成功；请检查该 Bot 的凭证与配置',
            500,
          );
        }
        // Clean the staged credential, but preserve the cooperative-cancel
        // identity so the manager treats it as a cancel rather than a 500.
        if (cancelled) throw error;
        throw publicError(error);
      }
      if (cancelled) throw error;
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
      let rollbackFailed = false;
      // Stop an uncertain partial start before restoring direct credentials.
      try {
        const stopped = await this.options.stopBot(request.appId);
        if (!stopped.ok) rollbackFailed = true;
      } catch { rollbackFailed = true; }
      try {
        await this.rollbackConfig(request.appId, committedRecord!, previousRecord ?? null, created);
        restoreCredential(credentialRef, previousCredential);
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

  private isAlreadyApplied(request: HostedBotEnrollmentRequest, credentialRef: string): boolean {
    const row = this.currentRow(request.appId);
    const transport = row?.larkTransport as Record<string, unknown> | undefined;
    if (!transport || typeof transport !== 'object'
      || transport.mode !== 'hosted'
      || transport.platformUrl !== request.platformUrl
      || transport.hostedBotId !== request.hostedBotId
      || transport.credentialRef !== credentialRef) return false;
    try {
      const raw = readSecureHostFileSync(credentialRef);
      if (raw === null) return false;
      const credential = normalizeHostedCredential(JSON.parse(raw));
      normalizeHostedGenerationState(credential);
      return credential.hostedBotId === request.hostedBotId
        && credential.generation === request.generation
        && credential.incarnation === request.incarnation;
    } catch {
      return false;
    }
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
