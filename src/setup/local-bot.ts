import { isTMatesSelection } from '../adapters/tmates/selection.js';
import type { CliRuntimeConfig } from '../adapters/cli/runtime.js';
import type { CliId } from '../adapters/cli/types.js';
import type { CliLaunchMode } from '../core/cli-launch-mode.js';
import { normalizeLarkClientAssertionConfig, type LarkClientAssertionConfig } from '../im/lark/client-assertion.js';
import { CLIENT_ASSERTION_CUSTOM_BASE_UNSUPPORTED_MESSAGE, isUnsupportedClientAssertionBaseCombo } from '../im/lark/open-api-base-url.js';
import { larkHosts, normalizeBrand } from '../im/lark/lark-runtime-hosts.js';
import { parseLarkTransportConfig } from '../im/lark/hosted/transport-config.js';
import { assertHostedCredentialFileReady } from '../im/lark/hosted/hosted-credential.js';
import type { BotConfig } from '../bot-registry.js';
import { isBotEntryDisabled } from '../core/bot-entry-disabled.js';

/**
 * Persisted local bots: a fleet entry with no Feishu app.
 *
 * `larkAppId` stays the historical daemon / dashboard / session key, but for
 * these bots it is a stable local identity (`local_<slug>`), not a Feishu
 * `cli_` app id. `apiOnly` is what actually turns Feishu transport off;
 * `localIdentity` records that the id was minted for that purpose.
 */
export const LOCAL_BOT_ID_RE = /^local_[A-Za-z0-9._-]{1,80}$/;

export function isLocalBotId(id: unknown): id is string {
  return typeof id === 'string' && LOCAL_BOT_ID_RE.test(id);
}

/**
 * Fleet `botmux start` must not call Feishu for these bots. A truthy but
 * malformed `clientAssertion` does NOT qualify: the preflight rejects the entry
 * (the daemon would fail config normalization later anyway) instead of silently
 * skipping every structural check.
 */
export function botSkipsFeishuCredentialCheck(bot: { apiOnly?: unknown; clientAssertion?: unknown } | null | undefined): boolean {
  if (bot?.apiOnly === true) return true;
  return normalizeLarkClientAssertionConfig(bot?.clientAssertion) !== undefined;
}

export function allocateLocalBotId(displayName: string | undefined, taken: Iterable<string>): string {
  const used = new Set(taken);
  const base = slugForLocalId(displayName);
  const first = `local_${base}`;
  if (!used.has(first)) return first;
  for (let n = 2; n < 1000; n++) {
    const candidate = `local_${base}_${n}`;
    if (!used.has(candidate) && isLocalBotId(candidate)) return candidate;
  }
  throw new Error('无法分配本地机器人 id');
}

/** Re-run allocation against the locked, latest fleet snapshot before an append. */
export function reallocateLocalBotId<T extends {
  larkAppId?: string;
  displayName?: string;
  name?: string;
}>(record: T, taken: Iterable<string>): T & { larkAppId: string } {
  return {
    ...record,
    larkAppId: allocateLocalBotId(record.displayName ?? record.name, taken),
  };
}

export interface LocalBotDraft {
  displayName?: string;
  cliId: CliId;
  wrapperCli?: string;
  cliLaunchMode?: CliLaunchMode;
  cliPathOverride?: string;
  cliRuntime?: CliRuntimeConfig;
  workingDir?: string;
  defaultWorkingDir?: string;
  model?: string;
  backendType?: string;
  lang?: string;
  name?: string;
  existingIds: Iterable<string>;
}

export interface LocalBotRecord {
  larkAppId: string;
  apiOnly: true;
  localIdentity: true;
  cliId: CliId;
  displayName?: string;
  name?: string;
  wrapperCli?: string;
  cliLaunchMode?: CliLaunchMode;
  cliPathOverride?: string;
  cliRuntime?: CliRuntimeConfig;
  workingDir?: string;
  defaultWorkingDir?: string;
  model?: string;
  backendType?: string;
  lang?: 'zh' | 'en';
}

/** JSON object written to bots.json. No app secret and no Feishu owner. */
export function buildLocalBotRecord(draft: LocalBotDraft): LocalBotRecord {
  if (isTMatesSelection(draft.cliId, draft.wrapperCli)) throw new Error('TMates requires a Feishu/Lark bot.');
  const displayName = draft.displayName?.trim() || undefined;
  const larkAppId = allocateLocalBotId(displayName ?? draft.name, draft.existingIds);
  const record: LocalBotRecord = {
    larkAppId,
    apiOnly: true,
    localIdentity: true,
    cliId: draft.cliId,
  };
  if (displayName) record.displayName = displayName;
  if (draft.name?.trim()) record.name = draft.name.trim();
  else if (displayName) record.name = displayName;
  if (draft.wrapperCli) record.wrapperCli = draft.wrapperCli;
  if (draft.cliLaunchMode) record.cliLaunchMode = draft.cliLaunchMode;
  if (draft.cliPathOverride) record.cliPathOverride = draft.cliPathOverride;
  if (draft.cliRuntime) record.cliRuntime = draft.cliRuntime;
  if (draft.workingDir) record.workingDir = draft.workingDir;
  if (draft.defaultWorkingDir) record.defaultWorkingDir = draft.defaultWorkingDir;
  if (draft.model?.trim()) record.model = draft.model.trim();
  if (draft.backendType) record.backendType = draft.backendType;
  if (draft.lang === 'zh' || draft.lang === 'en') record.lang = draft.lang;
  return record;
}

export interface FleetCredentialBot {
  larkAppId?: string;
  larkAppSecret?: string;
  apiOnly?: boolean;
  disabled?: boolean;
  /** 单 Bot 自定义 OpenAPI 基址；启动预检必须与运行时走同一域，否则私有网关
   *  独有的应用会被官方域误判为凭证无效而中止 fleet 启动。 */
  openApiBaseUrl?: string;
  clientAssertion?: LarkClientAssertionConfig | null;
  larkTransport?: BotConfig['larkTransport'];
}

/**
 * The credential half of `botmux start`. Local / apiOnly / keyless clientAssertion bots are skipped
 * before any appSecret check or `tenant_access_token` call. A normal Feishu bot
 * with a missing secret still fails closed. Network/unknown validation errors
 * stay warnings (the daemon retries) and do not land in the returned list.
 */
export async function findInvalidFleetCredentials(
  bots: FleetCredentialBot[],
  opts: {
    blockedBotIds?: ReadonlySet<string>;
    validate: (
      appId: string,
      secret: string,
      brand: 'feishu' | 'lark',
      openApiBaseUrl?: string,
      bot?: FleetCredentialBot,
    ) => Promise<{ ok: true } | { ok: false; error: string; message: string }>;
    brandOf: (bot: FleetCredentialBot) => 'feishu' | 'lark';
    warn?: (line: string) => void;
  },
): Promise<Array<{ appId: string; reason: string }>> {
  const invalid: Array<{ appId: string; reason: string }> = [];
  for (const bot of bots) {
    if (!bot || typeof bot !== 'object' || Array.isArray(bot)) {
      invalid.push({ appId: '(无效条目)', reason: 'bots.json 条目必须是对象' });
      continue;
    }
    // Disabled rows are reserved array slots, not launch candidates: never
    // validate their old credentials or let them block a fleet start.
    if (isBotEntryDisabled(bot)) continue;
    const rawAppId = typeof bot.larkAppId === 'string' ? bot.larkAppId : '';
    const rawAppSecret = typeof bot.larkAppSecret === 'string' ? bot.larkAppSecret : '';
    if (rawAppId && opts.blockedBotIds?.has(rawAppId)) continue;
    // appId is required for every real entry — including local/apiOnly/keyless
    // bots — and must not carry whitespace: bot-registry passes raw strings to
    // the daemon, so a padded id would resolve a different app.
    if (!rawAppId.trim()) {
      invalid.push({ appId: rawAppId.trim() || '(空 appId)', reason: 'larkAppId 缺失' });
      continue;
    }
    if (rawAppId !== rawAppId.trim()) {
      invalid.push({ appId: rawAppId.trim(), reason: 'larkAppId 包含首尾空白字符' });
      continue;
    }
    // Run the same strict transport parser as the daemon and write validator.
    // Deterministic malformations (missing platformUrl, relative credentialRef,
    // unknown keys) are config errors here, not transient network warnings.
    let parsedTransport: ReturnType<typeof parseLarkTransportConfig> | undefined;
    if (bot.larkTransport !== undefined) {
      try {
        parsedTransport = parseLarkTransportConfig(bot.larkTransport, `Bot ${rawAppId.trim()}.larkTransport`);
      } catch (error) {
        invalid.push({ appId: rawAppId.trim(), reason: error instanceof Error ? error.message : String(error) });
        continue;
      }
    }
    const hostedTransport = parsedTransport?.mode === 'hosted';
    // Hosted rows deliberately ignore residual direct credentials.
    if (!hostedTransport) {
      // A present but unparseable clientAssertion fails the preflight here rather
      // than skipping the whole record (and the appId/whitespace gates above).
      const assertionConfig = normalizeLarkClientAssertionConfig(bot.clientAssertion);
      if (bot.clientAssertion !== undefined && bot.clientAssertion !== null && !assertionConfig) {
        invalid.push({
          appId: rawAppId.trim(),
          reason: 'clientAssertion 配置非法：必须是 { command: string, args?: string[] } 或 { tsp: { psm: string, ... } }',
        });
        continue;
      }
      // clientAssertion 的 OAuth/aud 链仅适配官方域名；自定义 OpenAPI 基址组合
      // （含 brand env / 用户配置 / 平台默认层注入的有效域）尚未适配 oauthBaseUrl，
      // 启动预检按有效域直接拒绝并给出可操作原因（R13/R14）。
      const effectiveOpenApiOrigin = larkHosts(
        normalizeBrand(opts.brandOf(bot)),
        typeof bot.openApiBaseUrl === 'string' ? bot.openApiBaseUrl : undefined,
      ).openApi;
      if (isUnsupportedClientAssertionBaseCombo(!!assertionConfig, effectiveOpenApiOrigin, Boolean(assertionConfig?.oauthBaseUrl))) {
        invalid.push({ appId: rawAppId.trim(), reason: CLIENT_ASSERTION_CUSTOM_BASE_UNSUPPORTED_MESSAGE });
        continue;
      }
    }
    if (bot.apiOnly === true || (!hostedTransport && botSkipsFeishuCredentialCheck(bot))) continue;
    if (hostedTransport && parsedTransport?.mode === 'hosted' && !parsedTransport.credentialRef) {
      invalid.push({ appId: rawAppId.trim(), reason: 'larkTransport.credentialRef 缺失' });
      continue;
    }
    // A persisted file ref must be locally readable/valid before any network
    // probe: a missing/unreadable/0600-bad file fails identically on every
    // request and is a deterministic config error, not a transient network one.
    if (hostedTransport && parsedTransport?.mode === 'hosted' && parsedTransport.credentialRef) {
      try {
        assertHostedCredentialFileReady(parsedTransport.credentialRef);
      } catch (error) {
        invalid.push({
          appId: rawAppId.trim(),
          reason: error instanceof Error ? error.message : 'hosted credential file is not ready',
        });
        continue;
      }
    }
    if (!hostedTransport && !rawAppSecret.trim()) {
      invalid.push({ appId: rawAppId.trim(), reason: 'larkAppId/larkAppSecret 缺失' });
      continue;
    }
    if (!hostedTransport && rawAppSecret !== rawAppSecret.trim()) {
      // bot-registry passes raw strings to the daemon; reject leading/trailing
      // whitespace instead of validating trimmed values that differ at runtime.
      invalid.push({ appId: rawAppId.trim(), reason: 'larkAppSecret 包含首尾空白字符' });
      continue;
    }
    const verdict = hostedTransport
      ? await opts.validate(
        rawAppId,
        rawAppSecret,
        opts.brandOf(bot),
        typeof bot.openApiBaseUrl === 'string' ? bot.openApiBaseUrl : undefined,
        bot,
      )
      : await opts.validate(
        rawAppId,
        rawAppSecret,
        opts.brandOf(bot),
        typeof bot.openApiBaseUrl === 'string' ? bot.openApiBaseUrl : undefined,
      );
    if (verdict.ok) continue;
    if (verdict.error === 'invalid_credentials') {
      invalid.push({ appId: rawAppId, reason: verdict.message });
      continue;
    }
    opts.warn?.(`⚠️  [${rawAppId}] 启动前凭证验证未成功（${verdict.error}）: ${verdict.message}`);
    opts.warn?.('   daemon 仍会启动；启动后 dispatcher 会自行重试。');
  }
  return invalid;
}

function slugForLocalId(displayName: string | undefined): string {
  const ascii = (displayName ?? '')
    .trim()
    .toLowerCase()
    .normalize('NFKD')
    .replace(/[^a-z0-9]+/g, '_')
    .replace(/^_+|_+$/g, '')
    .slice(0, 40);
  const base = ascii || 'bot';
  return isLocalBotId(`local_${base}`) ? base : 'bot';
}
