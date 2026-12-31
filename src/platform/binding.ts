// 平台绑定状态：存在 ~/.botmux/platform.json。
// v1 是单平台对象；v2 同时保存多平台列表与主平台镜像，旧版本仍能读顶层字段。
import { createHash, randomBytes } from 'node:crypto';
import { lstatSync } from 'node:fs';
import { join } from 'node:path';
import { homedir } from 'node:os';
import {
  readSecureHostFileSync,
  unlinkSecureHostFileSync,
  UnsafeHostAuthorityFileError,
  withSecureHostParentSync,
  writeSecureHostFileSync,
  type SecureHostParentHandle,
} from './secure-host-file.js';
import { clearPlatformClientDefaults, clearPlatformClientDefaultsForRebind } from './client-defaults.js';
import {
  normalizePlatformSubdomainSeparator,
  platformHistoricalMachineBaseUrlsForBinding,
  platformMachineAuthorityForBinding,
  platformMachineBaseUrlForBinding,
  platformTerminalBaseUrlForBinding,
  type PlatformSubdomainSeparator,
} from './machine-url.js';
import { isReciprocalSameMachineAlias, normalizeCompanionOrigins } from './origin-pair.js';

export interface PlatformBinding {
  /** 平台对外地址 */
  platformUrl: string;
  /** 本机稳定标识（在同一平台内重绑保持不变） */
  machineId: string;
  /** 同 URL/machine/token 重绑也递增的持久 incarnation；旧记录缺省为 0。 */
  bindingGeneration?: number;
  /** 用于 pending 条件清理的请求别名；重绑时保留仍可能未清理的旧代际。 */
  requestMachineId?: string;
  /** 隧道凭证（自包含签名，平台验签） */
  machineToken: string;
  /** 机器展示名（默认机器名） */
  name?: string;
  /** 本机所属的平台团队（成员关系下沉到部署本地，平台零存储靠各机上报重组） */
  teams?: PlatformTeam[];
  /**
   * 经 bind 配置或隧道 registered 验证的同平台伴生 origin。当前双域协议至多一项；
   * 缺省/空数组表示单域。运行期故障转移不修改绑定身份，只选择内存中的活动入口。
   */
  companionOrigins?: string[];
  /**
   * 机器子域分隔符：缺省为 "."（m-<id>.<host>），平台启用扁平子域时下发 "-"
   * （m-<id>-<host>），以便复用一级泛域名 TLS 证书。
   */
  subdomainSeparator?: PlatformSubdomainSeparator;
  /** @deprecated 遗留字段：仅为兼容旧 platform.json 而保留解析，运行期已不再读取。 */
  ipFamily?: 4 | 6;
}

export interface PlatformTeam {
  teamId: string;
  teamName: string;
}

export interface PlatformBindingSnapshot {
  revision: number;
  /** Subset of revision advances caused by companion/team metadata writes. */
  metadataRevision: number;
  primary: PlatformBinding | null;
  bindings: PlatformBinding[];
}

export interface PlatformBindingAuthScopeChange {
  previous: PlatformBinding;
  next: PlatformBinding;
}

const authScopeListeners = new Set<(change: PlatformBindingAuthScopeChange) => void>();

/** Scope carried by the companion itself, or by the binding origin when single-origin. */
export function platformBindingAuthScopeOrigin(binding: PlatformBinding): string {
  return binding.companionOrigins?.[0] ?? binding.platformUrl;
}

export function onPlatformBindingAuthScopeChange(
  listener: (change: PlatformBindingAuthScopeChange) => void,
): () => void {
  authScopeListeners.add(listener);
  return () => authScopeListeners.delete(listener);
}

function notifyAuthScopeChange(previous: PlatformBinding, next: PlatformBinding): void {
  if (platformBindingAuthScopeOrigin(previous) === platformBindingAuthScopeOrigin(next)) return;
  for (const listener of authScopeListeners) {
    try { listener({ previous, next }); } catch { /* committed binding state must not roll back */ }
  }
}

interface PlatformBindingState {
  /** Monotonic identity/pending generation; primary/team metadata writes do not advance it. */
  revision: number;
  /** Monotonic subset of revision used to distinguish metadata writes from unbind/rebind. */
  metadataRevision: number;
  primary: string | null;
  bindings: PlatformBinding[];
}

type NonThenable<T> = T extends PromiseLike<unknown> ? never : T;

export const PLATFORM_BINDING_PATH = join(homedir(), '.botmux', 'platform.json');
/** Survives deletion of the last binding, cancelling late device-auth approvals. */
export const PLATFORM_BINDING_REVISION_PATH = join(homedir(), '.botmux', 'platform-binding-revision');
/** Metadata-only subset; separate so older versions can still parse the legacy numeric tombstone. */
export const PLATFORM_BINDING_METADATA_REVISION_PATH = join(homedir(), '.botmux', 'platform-binding-metadata-revision');
/** Global rebind incarnation; survives deletion of every binding row. */
export const PLATFORM_BINDING_GENERATION_PATH = join(homedir(), '.botmux', 'platform-binding-generation');
/**
 * Ceiling for platform.json. The v2 store keeps every platform plus per-platform
 * teams and a full v1 primary mirror, so it can legitimately exceed the 64 KiB
 * single-credential default. Every read/write/remove path for this leaf must use
 * the same ceiling, otherwise a committed file becomes unreadable/unremovable.
 */
export const PLATFORM_BINDING_MAX_BYTES = 256 * 1024;
/** Durable record of remote-unbound deletes whose local persistence kept failing. */
export const PLATFORM_PENDING_REMOVALS_PATH = join(homedir(), '.botmux', 'platform-pending-removals.json');
/** Write-ahead revision whose derived OAuth redirect URLs still need remote reconciliation. */
export const PLATFORM_OAUTH_REDIRECT_REPAIR_PENDING_PATH = join(homedir(), '.botmux', 'platform-oauth-redirect-repair-pending');
/** Exact removed identities whose saved OAuth base still needs a config cleanup retry. */
export const PLATFORM_PENDING_OAUTH_CLEANUP_PATH = join(homedir(), '.botmux', 'platform-pending-oauth-cleanup.json');
/** Durable per-platform pending machineId allocated before network bind requests. */
export const PLATFORM_PENDING_MACHINE_ID_PATH = join(homedir(), '.botmux', 'platform-pending-machine-id.json');

/** Exact identity plus one independent revocation operation generation. */
export interface PendingPlatformRemoval {
  /** Unique per remote-unbound operation; old v1 rows get a stable legacy ID. */
  removalId: string;
  platformUrl: string;
  machineId: string;
  machineToken: string;
  /** Exact binding incarnation captured by the tunnel/pending operation. */
  bindingGeneration?: number;
  /** 本次解绑操作开始时的请求侧 pending ID；缺失的旧记录绝不猜删新代际。 */
  requestMachineId?: string;
  /** Atomic alias-group intent. Every row carries the same ID and exact source generation. */
  groupId?: string;
  groupSource?: {
    platformUrl: string;
    machineId: string;
    machineToken: string;
    bindingGeneration?: number;
  };
}

export type PendingPlatformRemovalInput = Omit<PendingPlatformRemoval, 'removalId'> & {
  removalId?: string;
};

function isLocalHttpHostname(hostname: string): boolean {
  const normalized = hostname.replace(/^\[|\]$/g, '').toLowerCase();
  return normalized === 'localhost' || normalized === '127.0.0.1' || normalized === '::1';
}

/** 规范化平台根地址；非本机 HTTP、凭证、子路径、query 与 hash 一律拒绝。 */
export function normalizePlatformUrl(input: string): string {
  const raw = input.trim();
  if (!raw) throw new Error('平台地址不能为空');
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new Error('平台地址不是合法 URL');
  }
  if (url.protocol !== 'https:' && !(url.protocol === 'http:' && isLocalHttpHostname(url.hostname))) {
    throw new Error('平台地址必须使用 https://（仅本机测试可使用 http://localhost、127.0.0.1 或 [::1]）');
  }
  if (!url.hostname || url.username || url.password) throw new Error('平台地址不能包含用户名或密码');
  if (url.pathname !== '/' || url.search || url.hash) {
    throw new Error('平台地址只能是根地址，不能包含路径、查询参数或片段');
  }
  return url.origin;
}

/**
 * Lenient normalization for values already persisted by older versions.
 *
 * Before the multi-platform rewrite the binding reader only required
 * `platformUrl` to be a string and `botmux bind <blob>` imposed no scheme
 * check, so existing deployments may have a non-loopback `http://` platform
 * URL on disk. New input still goes through the strict {@link normalizePlatformUrl};
 * reading a legacy file must not silently drop the whole binding (which would
 * stop every tunnel after upgrade).
 */
export function normalizePersistedPlatformUrl(input: string): string {
  const raw = input.trim();
  if (!raw) throw new Error('平台地址不能为空');
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new Error('平台地址不是合法 URL');
  }
  if (url.protocol !== 'https:' && url.protocol !== 'http:') {
    throw new Error('平台地址协议必须是 http 或 https');
  }
  if (!url.hostname || url.username || url.password) throw new Error('平台地址不能包含用户名或密码');
  return url.origin;
}

function normalizeTeams(raw: unknown): PlatformTeam[] | undefined {
  if (!Array.isArray(raw)) return undefined;
  return raw.flatMap((entry): PlatformTeam[] => {
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) return [];
    const team = entry as Record<string, unknown>;
    return typeof team.teamId === 'string' && typeof team.teamName === 'string'
      ? [{ teamId: team.teamId, teamName: team.teamName }]
      : [];
  });
}

function normalizeBinding(raw: unknown, mode: 'read' | 'write' = 'write'): PlatformBinding | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const value = raw as Record<string, unknown>;
  if (typeof value.platformUrl !== 'string' || typeof value.machineId !== 'string' || typeof value.machineToken !== 'string') {
    return null;
  }
  const machineId = value.machineId.trim();
  if (!machineId || !value.machineToken) return null;
  try {
    const normalizeUrl = mode === 'read' ? normalizePersistedPlatformUrl : normalizePlatformUrl;
    const binding: PlatformBinding = {
      platformUrl: normalizeUrl(value.platformUrl),
      machineId,
      machineToken: value.machineToken,
    };
    if (typeof value.requestMachineId === 'string' && value.requestMachineId.trim()) {
      binding.requestMachineId = value.requestMachineId.trim();
    }
    if (value.bindingGeneration !== undefined) {
      if (typeof value.bindingGeneration !== 'number' || !Number.isSafeInteger(value.bindingGeneration)
        || value.bindingGeneration < 1) return null;
      binding.bindingGeneration = value.bindingGeneration;
    }
    if (typeof value.name === 'string') binding.name = value.name;
    const teams = normalizeTeams(value.teams);
    if (teams) binding.teams = teams;
    if (value.companionOrigins !== undefined) {
      // Companion metadata is optional authority, not a reason to discard the
      // whole machine credential. Invalid metadata simply disables failover.
      binding.companionOrigins = normalizeCompanionOrigins(value.companionOrigins, binding.platformUrl);
    }
    const subdomainSeparator = normalizePlatformSubdomainSeparator(value.subdomainSeparator, binding.platformUrl);
    if (subdomainSeparator) binding.subdomainSeparator = subdomainSeparator;
    return binding;
  } catch {
    return null;
  }
}

function parseBindingState(raw: string | null): PlatformBindingState {
  if (raw === null) return { revision: 0, metadataRevision: 0, primary: null, bindings: [] };
  const value = JSON.parse(raw) as Record<string, unknown>;
  if (!value || typeof value !== 'object' || Array.isArray(value)) return { revision: 0, metadataRevision: 0, primary: null, bindings: [] };

  const candidates = value.version === 2 && Array.isArray(value.bindings) ? value.bindings : [value];
  const bindings: PlatformBinding[] = [];
  const seen = new Set<string>();
  for (const candidate of candidates) {
    const binding = normalizeBinding(candidate, 'read');
    if (!binding || seen.has(binding.platformUrl)) continue;
    seen.add(binding.platformUrl);
    bindings.push(binding);
  }
  // 损坏或手工编辑过的 v2 若列表全部不可用，仍尝试兼容顶层旧镜像。
  if (bindings.length === 0 && value.version === 2 && Array.isArray(value.bindings)) {
    const mirror = normalizeBinding(value, 'read');
    if (mirror) bindings.push(mirror);
  }
  let primary: string | null = null;
  if (typeof value.primary === 'string') {
    try {
      const normalized = normalizePersistedPlatformUrl(value.primary);
      if (bindings.some(binding => binding.platformUrl === normalized)) primary = normalized;
    } catch { /* fall back to the first valid binding */ }
  }
  primary ??= bindings[0]?.platformUrl ?? null;
  const revision = typeof value.revision === 'number' && Number.isSafeInteger(value.revision) && value.revision >= 0
    ? value.revision
    : 0;
  const metadataRevision = typeof value.metadataRevision === 'number'
    && Number.isSafeInteger(value.metadataRevision) && value.metadataRevision >= 0
    ? value.metadataRevision
    : 0;
  return { revision, metadataRevision, primary, bindings };
}

function readPersistedRevision(): number {
  const raw = readSecureHostFileSync(PLATFORM_BINDING_REVISION_PATH);
  if (raw === null) return 0;
  const revision = Number(raw.trim());
  if (!Number.isSafeInteger(revision) || revision < 0) throw new Error('平台绑定代际文件损坏');
  return revision;
}

function readPersistedMetadataRevision(): number {
  const raw = readSecureHostFileSync(PLATFORM_BINDING_METADATA_REVISION_PATH);
  if (raw === null) return 0;
  const revision = Number(raw.trim());
  if (!Number.isSafeInteger(revision) || revision < 0) throw new Error('平台绑定元数据代际文件损坏');
  return revision;
}

function withPersistedRevision(state: PlatformBindingState): PlatformBindingState {
  return {
    ...state,
    revision: Math.max(state.revision, readPersistedRevision()),
    metadataRevision: Math.max(state.metadataRevision, readPersistedMetadataRevision()),
  };
}

/** Advance the legacy numeric tombstone before the corresponding mutation commits. */
function writeRevision(nextRevision: number): void {
  writeSecureHostFileSync(PLATFORM_BINDING_REVISION_PATH, `${nextRevision}\n`);
}

/**
 * Metadata writes advance the legacy tombstone FIRST, then their own subset.
 * A crash between the two is conservative (total advanced more than metadata),
 * so a later bind rejects instead of hiding an identity mutation.
 */
function writeMetadataRevision(nextRevision: number): void {
  writeSecureHostFileSync(PLATFORM_BINDING_METADATA_REVISION_PATH, `${nextRevision}\n`);
}

function nextBindingGeneration(state: PlatformBindingState): number {
  const raw = readSecureHostFileSync(PLATFORM_BINDING_GENERATION_PATH);
  const persisted = raw === null ? 0 : Number(raw.trim());
  if (!Number.isSafeInteger(persisted) || persisted < 0) throw new Error('平台绑定 incarnation 代际文件损坏');
  const rows = state.bindings.reduce((max, binding) => Math.max(max, binding.bindingGeneration ?? 0), 0);
  return Math.max(persisted, rows) + 1;
}

function writeBindingGeneration(generation: number): void {
  writeSecureHostFileSync(PLATFORM_BINDING_GENERATION_PATH, `${generation}\n`);
}

/**
 * Serialize a commit candidate and reject payloads above the read ceiling.
 * The check runs BEFORE the revision tombstone advances and before any leaf
 * write, so an oversized `--name`/team payload fails atomically without
 * changing the persisted state.
 */
function serializeCommit(state: PlatformBindingState): string {
  const data = serializedState(state);
  if (Buffer.byteLength(data, 'utf8') > PLATFORM_BINDING_MAX_BYTES) {
    throw new Error(
      `平台绑定状态超过 ${PLATFORM_BINDING_MAX_BYTES} 字节上限，本次未写入；请缩短机器名或减少团队条目`,
    );
  }
  return data;
}

function readBindingState(): PlatformBindingState {
  try {
    return withPersistedRevision(parseBindingState(readSecureHostFileSync(PLATFORM_BINDING_PATH, PLATFORM_BINDING_MAX_BYTES)));
  } catch (error) {
    // JSON parse failures still mean "unbound". Permission/symlink failures are
    // also fail-closed for callers, but carry a clear recovery hint.
    if (error instanceof UnsafeHostAuthorityFileError) {
      console.error(
        `[platform-binding] 拒绝读取 ${PLATFORM_BINDING_PATH}: ${error.message}`
        + '（请确保文件权限为 0600、路径不是符号链接，且 ~/.botmux 不可被组/其他用户写入；例: chmod 600 ~/.botmux/platform.json）',
      );
    }
    return { revision: 0, metadataRevision: 0, primary: null, bindings: [] };
  }
}

function primaryOf(state: PlatformBindingState): PlatformBinding | null {
  return state.bindings.find(binding => binding.platformUrl === state.primary) ?? state.bindings[0] ?? null;
}

function serializedState(state: PlatformBindingState): string {
  const primary = primaryOf(state);
  if (!primary) throw new Error('不能写入空的平台绑定状态');
  const bindings = state.bindings.map(binding => ({ ...binding, ...(binding.teams ? { teams: binding.teams.map(team => ({ ...team })) } : {}) }));
  const mirrored = bindings.find(binding => binding.platformUrl === primary.platformUrl)!;
  return `${JSON.stringify({
    version: 2,
    revision: state.revision,
    metadataRevision: state.metadataRevision,
    primary: mirrored.platformUrl,
    bindings,
    // v1 镜像：旧版本与未迁移调用方仍只读这些顶层字段。
    platformUrl: mirrored.platformUrl,
    machineId: mirrored.machineId,
    ...(mirrored.bindingGeneration !== undefined ? { bindingGeneration: mirrored.bindingGeneration } : {}),
    machineToken: mirrored.machineToken,
    ...(mirrored.requestMachineId !== undefined ? { requestMachineId: mirrored.requestMachineId } : {}),
    ...(mirrored.name !== undefined ? { name: mirrored.name } : {}),
    ...(mirrored.teams !== undefined ? { teams: mirrored.teams } : {}),
    ...(mirrored.companionOrigins !== undefined ? { companionOrigins: mirrored.companionOrigins } : {}),
    ...(mirrored.subdomainSeparator !== undefined ? { subdomainSeparator: mirrored.subdomainSeparator } : {}),
  }, null, 2)}\n`;
}

function sameIdentity(left: PlatformBinding | null, right: PlatformBinding | null): boolean {
  return !!left && !!right && left.platformUrl === right.platformUrl && left.machineId === right.machineId;
}

function sameCompanions(left: PlatformBinding, right: PlatformBinding): boolean {
  const a = left.companionOrigins ?? [];
  const b = right.companionOrigins ?? [];
  return a.length === b.length && a.every((origin, index) => origin === b[index]);
}

/**
 * A registered ACK or team-sync may advance the revision while a bind request is
 * on the network. Only those metadata writes are mergeable: every identity,
 * credential, request alias, display name, primary and row must still match the
 * snapshot. Alias-authority companions are additionally frozen because the bind
 * plan relied on their exact pair proof.
 */
function hasOnlyMergeableBindingDrift(
  expected: PlatformBindingSnapshot,
  current: PlatformBindingState,
  companionAuthorityUrls: ReadonlySet<string>,
): boolean {
  if ((expected.primary?.platformUrl ?? null) !== current.primary
    || expected.bindings.length !== current.bindings.length) return false;
  const before = new Map(expected.bindings.map(binding => [binding.platformUrl, binding]));
  for (const binding of current.bindings) {
    const previous = before.get(binding.platformUrl);
    if (!previous
      || previous.machineId !== binding.machineId
      || previous.machineToken !== binding.machineToken
      || (previous.bindingGeneration ?? 0) !== (binding.bindingGeneration ?? 0)
      || previous.requestMachineId !== binding.requestMachineId
      || previous.name !== binding.name
      || (companionAuthorityUrls.has(binding.platformUrl) && !sameCompanions(previous, binding))) {
      return false;
    }
  }
  return true;
}

function withLockedBindingState<T>(
  mutate: (state: PlatformBindingState, parent: SecureHostParentHandle) => NonThenable<T>,
): T {
  return withSecureHostParentSync<T>(PLATFORM_BINDING_PATH, parent => parent.withLeafLock<T>(() => {
    let state: PlatformBindingState;
    try {
      state = withPersistedRevision(parseBindingState(parent.readLeaf(PLATFORM_BINDING_MAX_BYTES)));
    } catch (error) {
      // Match the legacy write behaviour: malformed JSON can be repaired by a
      // fresh bind, while unsafe host-file shapes have already thrown above.
      if (error instanceof SyntaxError) {
        // Repair malformed JSON without ever lowering the independent durable
        // tombstone: an older approval may still be waiting on that generation.
        state = withPersistedRevision({ revision: 0, metadataRevision: 0, primary: null, bindings: [] });
      } else throw error;
    }
    return mutate(state, parent);
  }) as NonThenable<T>);
}

/** 返回 primary 主平台；未显式指定或 primary 无效时回退到首个合法绑定。 */
export function readPlatformBinding(): PlatformBinding | null {
  return primaryOf(readBindingState());
}

/** 返回全部合法绑定，按 platformUrl 去重。 */
export function readPlatformBindings(): PlatformBinding[] {
  return readBindingState().bindings;
}

export function readPlatformBindingByUrl(platformUrl: string): PlatformBinding | null {
  let normalized: string;
  try {
    normalized = normalizePersistedPlatformUrl(platformUrl);
  } catch {
    return null;
  }
  return readPlatformBindings().find(binding => binding.platformUrl === normalized) ?? null;
}

export function readPlatformBindingSnapshot(): PlatformBindingSnapshot {
  // Device-auth commit relies on identity + revision coming from one generation.
  // Hold the same leaf lock as mutations across BOTH file reads.
  return withLockedBindingState(state => ({
    revision: state.revision,
    metadataRevision: state.metadataRevision,
    primary: primaryOf(state),
    bindings: state.bindings,
  }));
}

/**
 * Pin the latest primary identity while running a synchronous post-commit side
 * effect. A bind that lost the generation race therefore derives its callback
 * from the newer winner rather than from its own stale upsert return value.
 * The callback may acquire the global-config lock (binding -> config order), but
 * must never return a Promise or re-enter binding mutations.
 */
export function withCurrentPrimaryPlatformBinding<T>(
  action: (primary: PlatformBinding | null) => NonThenable<T>,
): T {
  return withLockedBindingState(state => action(primaryOf(state)));
}

export function readPlatformBindingRevision(): number {
  return readBindingState().revision;
}

/**
 * 旧写入接口：仍以传入绑定替换整个文件。新流程应使用 upsertPlatformBinding，
 * 避免追加平台时覆盖既有绑定。写出的 v2 文件保留 v1 顶层镜像。
 */
export function writePlatformBinding(binding: PlatformBinding): void {
  const normalized = normalizeBinding(binding);
  if (!normalized) throw new Error('平台绑定字段无效');
  const previousState = readBindingState();
  const previous = primaryOf(previousState);
  normalized.bindingGeneration = nextBindingGeneration(previousState);
  if (!sameIdentity(previous, normalized)) {
    // 先清旧平台默认基址，再提交新身份，消除跨平台缓存污染的中断窗口。
    clearPlatformClientDefaultsForRebind();
  }
  const nextRevision = previousState.revision + 1;
  const data = serializeCommit({
    revision: nextRevision,
    metadataRevision: previousState.metadataRevision,
    primary: normalized.platformUrl,
    bindings: [normalized],
  });
  const previousSeparator = previous?.platformUrl === normalized.platformUrl
    ? previous.subdomainSeparator : undefined;
  if (previousSeparator !== normalized.subdomainSeparator) {
    writeSecureHostFileSync(PLATFORM_OAUTH_REDIRECT_REPAIR_PENDING_PATH, `${nextRevision}\n`);
  }
  // 先推进旧平台代际墓碑，再提交新身份叶子，消除跨平台缓存污染的中断窗口。
  writeBindingGeneration(normalized.bindingGeneration);
  writeRevision(nextRevision);
  writeSecureHostFileSync(PLATFORM_BINDING_PATH, data, PLATFORM_BINDING_MAX_BYTES);
  if (previous) notifyAuthScopeChange(previous, normalized);
}

/** 按规范化 platformUrl 新增或覆盖一个平台；默认不改变已有主平台。 */
export function upsertPlatformBinding(
  binding: PlatformBinding,
  opts: {
    makePrimary?: boolean;
    /** Strict generation guard used by legacy callers. */
    expectedRevision?: number;
    /** Bind guard that permits only companion/team drift from this exact snapshot. */
    expectedSnapshot?: PlatformBindingSnapshot;
    /** Alias proof inputs whose companions must not drift even when other metadata may. */
    companionAuthorityUrls?: readonly string[];
    pendingMachineId?: string;
    /** Null requires the platform to remain absent; identity matches ignore metadata-only writes. */
    expectedBinding?: { machineId: string; machineToken: string } | null;
  } = {},
): { primary: string; bindings: PlatformBinding[] } {
  const normalized = normalizeBinding(binding);
  if (!normalized) throw new Error('平台绑定字段无效');
  const cleanupRequestIds = new Set<string>();
  const saved = withLockedBindingState((state, parent) => {
    const expectedRevision = opts.expectedSnapshot?.revision ?? opts.expectedRevision;
    if (expectedRevision !== undefined && state.revision !== expectedRevision
      && (!opts.expectedSnapshot || state.revision < expectedRevision
        || state.metadataRevision - opts.expectedSnapshot.metadataRevision
          !== state.revision - expectedRevision
        || !hasOnlyMergeableBindingDrift(
          opts.expectedSnapshot,
          state,
          new Set(opts.companionAuthorityUrls ?? []),
        ))) {
      throw new Error('平台绑定状态已在绑定过程中变化；本次未覆盖其他操作，请重新执行 bind');
    }
    const previousPrimary = primaryOf(state);
    const index = state.bindings.findIndex(item => item.platformUrl === normalized.platformUrl);
    const existing = index >= 0 ? state.bindings[index] : undefined;
    const legacyPending = existing
      ? existing.requestMachineId === undefined
        ? capturePendingMachineIdForCleanup(normalized.platformUrl)
        : {}
      : opts.expectedSnapshot !== undefined
        ? capturePendingMachineIdForCleanup(normalized.platformUrl)
        : {};
    if (opts.expectedBinding !== undefined) {
      const matches = opts.expectedBinding === null
        ? existing === undefined
        : existing?.machineId === opts.expectedBinding.machineId
          && existing.machineToken === opts.expectedBinding.machineToken;
      if (!matches) {
        throw new Error('平台绑定身份已在凭证绑定期间变化；本次未覆盖其他操作，请重新执行 bind');
      }
    }
    // Keep the older request alias while its pending cleanup may still be
    // outstanding. A same-credential rebind can use the server-assigned ID as
    // its request ID without proving that the original request pending is gone.
    // For a legacy binding, learn the actual pending ID instead of guessing it
    // from the new request. If the leaf is unreadable, leave the alias unknown
    // so a later remove must re-capture rather than settling against the wrong ID.
    const requestMachineId = existing?.machineId !== normalized.machineId
      ? legacyPending.requestMachineId ?? (legacyPending.error !== undefined ? undefined : opts.pendingMachineId ?? normalized.requestMachineId)
      : existing?.requestMachineId
        ?? legacyPending.requestMachineId
        ?? (legacyPending.error !== undefined ? undefined : opts.pendingMachineId ?? normalized.requestMachineId);
    // A genuinely rotated identity starts a new request generation; retaining
    // the old alias would make a later remote-unbind cleanup target the retired
    // ID instead of the request that produced this binding.
    if (existing && existing.machineId !== normalized.machineId) {
      cleanupRequestIds.add(existing.requestMachineId ?? existing.machineId);
    }
    cleanupRequestIds.add(requestMachineId ?? normalized.machineId);
    if (opts.pendingMachineId) cleanupRequestIds.add(opts.pendingMachineId);
    const bindingGeneration = nextBindingGeneration(state);
    const next: PlatformBinding = {
      ...normalized,
      bindingGeneration,
      ...(requestMachineId !== undefined ? { requestMachineId } : {}),
      ...(normalized.name === undefined && existing?.name !== undefined ? { name: existing.name } : {}),
      ...(normalized.teams === undefined && existing?.teams !== undefined ? { teams: existing.teams } : {}),
      ...(normalized.companionOrigins === undefined && existing?.companionOrigins !== undefined
        ? { companionOrigins: existing.companionOrigins } : {}),
      // subdomainSeparator is server-advertised on every bind response: "-" when
      // flat mode is enabled, absent when the platform uses the default ".".
      // Absence must clear a previously learned "-" (platform flipped back or was
      // downgraded); unlike teams/companions it is not populated by other channels.
    };
    const bindings = [...state.bindings];
    if (index >= 0) bindings[index] = next;
    else bindings.push(next);
    const primary = opts.makePrimary || !previousPrimary ? next.platformUrl : previousPrimary.platformUrl;
    const nextPrimary = bindings.find(item => item.platformUrl === primary)!;
    if (!sameIdentity(previousPrimary, nextPrimary)) clearPlatformClientDefaultsForRebind();
    const nextRevision = state.revision + 1;
    const data = serializeCommit({ revision: nextRevision, metadataRevision: state.metadataRevision, primary, bindings });
    if (existing?.subdomainSeparator !== next.subdomainSeparator) {
      // Bind/rebind uses the same write-ahead repair generation as ACK updates.
      // Its existing best-effort repair may run now, but a crash/failure leaves
      // enough durable evidence for the next ordinary ACK to retry.
      writeSecureHostFileSync(PLATFORM_OAUTH_REDIRECT_REPAIR_PENDING_PATH, `${nextRevision}\n`);
    }
    writeBindingGeneration(bindingGeneration);
    writeRevision(nextRevision);
    parent.writeLeaf(data, PLATFORM_BINDING_MAX_BYTES);
    if (existing) notifyAuthScopeChange(existing, next);
    return { primary, bindings };
  });
  // Conditional cleanup covers both the outstanding alias preserved across a
  // rebind and the ID used by this request. Each entry must still match exactly:
  // a delayed completion must never delete a newer generation's pending record.
  for (const requestId of cleanupRequestIds) {
    try {
      clearPendingPlatformMachineId(normalized.platformUrl, requestId);
    } catch { /* best effort: platform.json is already durably committed */ }
  }
  return saved;
}

/** 切换主平台；只改变 primary 与 v1 镜像，不重排或丢弃其他平台。 */
export function setPrimaryPlatformBinding(platformUrl: string): PlatformBinding {
  const normalized = normalizePersistedPlatformUrl(platformUrl);
  return withLockedBindingState((state, parent) => {
    const nextPrimary = state.bindings.find(binding => binding.platformUrl === normalized);
    if (!nextPrimary) throw new Error(`平台尚未绑定: ${normalized}`);
    const previousPrimary = primaryOf(state);
    if (previousPrimary?.platformUrl !== nextPrimary.platformUrl) {
      clearPlatformClientDefaultsForRebind();
      const data = serializeCommit({
        revision: state.revision,
        metadataRevision: state.metadataRevision,
        primary: nextPrimary.platformUrl,
        bindings: state.bindings,
      });
      parent.writeLeaf(data, PLATFORM_BINDING_MAX_BYTES);
    }
    return nextPrimary;
  });
}

/**
 * A binding mutation may already be durable, but its request-side pending
 * cleanup failed. The captured request alias lets supervisor persist the exact
 * retry generation instead of guessing from the server-assigned machineId.
 */
export class PlatformPendingCleanupError extends Error {
  constructor(readonly requestMachineId: string | undefined, cause?: unknown) {
    super(
      `平台绑定已解除，但待完成 machineId 状态清理失败，将重试: ${cause instanceof Error ? cause.message : String(cause ?? '未知错误')}`,
      { cause },
    );
    this.name = 'PlatformPendingCleanupError';
  }
}

function capturePendingMachineIdForCleanup(platformUrl: string): {
  requestMachineId?: string;
  error?: unknown;
} {
  if (!pendingMachineIdFileExists()) return {};
  try {
    const raw = readSecureHostFileSync(PLATFORM_PENDING_MACHINE_ID_PATH, PLATFORM_BINDING_MAX_BYTES);
    const { entries, corrupt } = parsePendingMachineIds(raw);
    const current = Object.prototype.hasOwnProperty.call(entries, platformUrl) ? entries[platformUrl] : undefined;
    if (current !== undefined) return { requestMachineId: current };
    if (corrupt) return { error: new Error('待完成 machineId 文件损坏，无法确认目标代际') };
    return {};
  } catch (error) {
    return { error };
  }
}

/**
 * 解绑一个平台；省略 URL 表示全部解绑。删除主平台后首个剩余平台自动顺延。
 * 空绑定会删除 platform.json，并清理平台下发的客户端默认值。
 */
export function removePlatformBinding(
  platformUrl?: string,
  expected: {
    machineId?: string;
    machineToken?: string;
    requestMachineId?: string;
    bindingGeneration?: number;
    groupSource?: {
      platformUrl: string;
      machineId: string;
      machineToken: string;
      bindingGeneration?: number;
    };
  } = {},
): { removed: PlatformBinding[]; remaining: PlatformBinding[]; sourceReplaced?: boolean } {
  const normalized = platformUrl === undefined ? undefined : normalizePersistedPlatformUrl(platformUrl);
  const result = withLockedBindingState((state, parent): {
    removed: PlatformBinding[];
    remaining: PlatformBinding[];
    cleanup: 'none' | 'all' | 'removed-url' | 'absent-url' | 'source-replaced';
    requestMachineId?: string;
    error?: unknown;
    sourceReplaced?: boolean;
  } => {
    const previousPrimary = primaryOf(state);
    if (expected.groupSource) {
      const source = state.bindings.find(binding => binding.platformUrl === expected.groupSource!.platformUrl);
      if (source && (source.machineId !== expected.groupSource.machineId
        || source.machineToken !== expected.groupSource.machineToken
        || (source.bindingGeneration ?? 0) !== (expected.groupSource.bindingGeneration ?? 0))) {
        // The source was rebound after the group intent was queued. Check this
        // under the SAME binding leaf lock as the target delete so a mid-group
        // replacement cannot authorize deletion of the remaining siblings.
        return {
          removed: [], remaining: state.bindings,
          cleanup: 'source-replaced' as const,
          sourceReplaced: true,
        };
      }
    }
    const candidate = normalized === undefined
      ? undefined
      : state.bindings.find(binding => binding.platformUrl === normalized);
    // A delayed frame from a replaced tunnel must not delete the new identity.
    if (candidate && ((expected.machineId !== undefined && candidate.machineId !== expected.machineId)
      || (expected.machineToken !== undefined && candidate.machineToken !== expected.machineToken)
      || (expected.bindingGeneration !== undefined
        && (candidate.bindingGeneration ?? 0) !== expected.bindingGeneration))) {
      // A replacement identity is present: never touch its pending record.
      return { removed: [], remaining: state.bindings, cleanup: 'none' as const };
    }
    const removed = normalized === undefined
      ? [...state.bindings]
      : state.bindings.filter(binding => binding.platformUrl === normalized);
    if (normalized !== undefined && removed.length === 0) {
      // Already absent (idempotent retry after a prior partial cleanup). The
      // pending reconciliation below must still run so a leftover record from a
      // failed first cleanup gets retried instead of being skipped forever.
      return { removed: [], remaining: state.bindings, cleanup: 'absent-url' as const };
    }
    const removalCleanup = normalized === undefined || !candidate
      ? {}
      : candidate.requestMachineId !== undefined || expected.requestMachineId !== undefined
        ? { requestMachineId: expected.requestMachineId ?? candidate.requestMachineId }
        : capturePendingMachineIdForCleanup(normalized);
    const remaining = normalized === undefined
      ? []
      : state.bindings.filter(binding => binding.platformUrl !== normalized);
    if (remaining.length === 0) {
      // Durable tombstone even when platform.json is already absent.
      writeRevision(state.revision + 1);
      parent.removeLeaf(PLATFORM_BINDING_MAX_BYTES);
      clearPlatformClientDefaults();
      return {
        removed, remaining,
        ...removalCleanup,
        cleanup: normalized === undefined ? ('all' as const) : ('removed-url' as const),
      };
    }
    const primary = previousPrimary && remaining.some(binding => binding.platformUrl === previousPrimary.platformUrl)
      ? previousPrimary.platformUrl
      : remaining[0].platformUrl;
    const nextPrimary = remaining.find(binding => binding.platformUrl === primary)!;
    if (!sameIdentity(previousPrimary, nextPrimary)) clearPlatformClientDefaultsForRebind();
    const nextRevision = state.revision + 1;
    const data = serializeCommit({ revision: nextRevision, metadataRevision: state.metadataRevision, primary, bindings: remaining });
    writeRevision(nextRevision);
    parent.writeLeaf(data, PLATFORM_BINDING_MAX_BYTES);
    return {
      removed, remaining,
      ...removalCleanup,
      cleanup: normalized === undefined ? ('all' as const) : ('removed-url' as const),
    };
  });
  // A remote removal may only delete the request-side pending generation that
  // was captured when that operation started. In particular, an absent-url
  // retry must never confuse a newer pending record with its own leftover.
  if (result.cleanup === 'removed-url' && result.error !== undefined) {
    throw new PlatformPendingCleanupError(result.requestMachineId, result.error);
  }
  if (result.cleanup === 'all') {
    try {
      clearPendingPlatformMachineId();
    } catch (error) {
      throw new PlatformPendingCleanupError(undefined, error);
    }
  } else if (result.cleanup === 'removed-url') {
    if (result.requestMachineId !== undefined) {
      try {
        clearPendingPlatformMachineId(normalized, result.requestMachineId);
      } catch (error) {
        throw new PlatformPendingCleanupError(result.requestMachineId, error);
      }
    }
    // No pending record existed when the binding was removed. Do not touch a
    // record that a newer bind may create after the binding lock is released.
  } else if (result.cleanup === 'absent-url') {
    const hasExpectedIdentity = expected.machineId !== undefined
      || expected.machineToken !== undefined
      || expected.requestMachineId !== undefined;
    if (!hasExpectedIdentity) {
      // A direct, explicit unbind is authoritative; remote/supervisor callers
      // always provide the expected identity and take the guarded path below.
      try {
        clearPendingPlatformMachineId(normalized);
      } catch (error) {
        throw new PlatformPendingCleanupError(expected.requestMachineId, error);
      }
    } else {
      const expectedRequestId = expected.requestMachineId ?? expected.machineId;
      try {
        if (expectedRequestId === undefined) {
          const current = capturePendingMachineIdForCleanup(normalized!);
          if (current.error !== undefined) throw current.error;
          if (current.requestMachineId !== undefined) {
            throw new PlatformPendingCleanupError(undefined, new Error('旧解绑记录缺少请求 machineId 别名，无法确认待清理代际'));
          }
        } else {
          const cleared = clearPendingPlatformMachineId(normalized, expectedRequestId);
          if (!cleared && expected.requestMachineId === undefined) {
            // Legacy durable rows have no request alias. A missing target means
            // the old cleanup is done; a different target is not proof of
            // ownership, so keep the durable retry instead of deleting it.
            const current = capturePendingMachineIdForCleanup(normalized!);
            if (current.error !== undefined) throw current.error;
            if (current.requestMachineId !== undefined) {
              throw new PlatformPendingCleanupError(undefined, new Error('旧解绑记录缺少请求 machineId 别名，无法确认待清理代际'));
            }
          }
        }
      } catch (error) {
        if (error instanceof PlatformPendingCleanupError) throw error;
        throw new PlatformPendingCleanupError(expected.requestMachineId, error);
      }
    }
  }
  return result;
}

/** 旧的全量解绑接口：文件不存在或删除失败均按已清理处理。 */
export function clearPlatformBinding(): void {
  try {
    removePlatformBinding();
  } catch {
    // Preserve the legacy best-effort cleanup contract on unsafe/broken stores.
    try { unlinkSecureHostFileSync(PLATFORM_BINDING_PATH); } catch { /* ignore */ }
  }
  try {
    clearPendingPlatformMachineId();
  } catch {
    try { unlinkSecureHostFileSync(PLATFORM_PENDING_MACHINE_ID_PATH); } catch { /* ignore */ }
  }
  try { unlinkSecureHostFileSync(PLATFORM_OAUTH_REDIRECT_REPAIR_PENDING_PATH); } catch { /* ignore */ }
  try { unlinkSecureHostFileSync(PLATFORM_PENDING_OAUTH_CLEANUP_PATH); } catch { /* ignore */ }
  clearPlatformClientDefaults();
}

/** 主平台的管理 Dashboard 子域。 */
export function platformMachineBaseUrl(): string | null {
  const binding = readPlatformBinding();
  return binding ? platformMachineBaseUrlForBinding(binding) : null;
}

/** 主平台的 Web 终端子域。 */
export function platformTerminalBaseUrl(): string | null {
  const binding = readPlatformBinding();
  return binding ? platformTerminalBaseUrlForBinding(binding) : null;
}

export type PlatformBrowserSurface = 'management' | 'terminal-upgrade';

/**
 * 枚举所有已绑定平台的精确 m-/t- authority，绝不通配；每次调用重读以 fail-closed。
 * management 仅放行管理壳所在的 m-，terminal-upgrade 额外放行终端页所在的 t-。
 */
export function platformTrustedAuthorities(surface: PlatformBrowserSurface = 'management'): string[] {
  const authorities: string[] = [];
  const seen = new Set<string>();
  for (const binding of readPlatformBindings()) {
    const dashboardAuthority = platformMachineAuthorityForBinding(binding, 'dashboard');
    if (!dashboardAuthority) continue;
    const values = surface === 'terminal-upgrade'
      ? [dashboardAuthority, platformMachineAuthorityForBinding(binding, 'terminal')].filter((v): v is string => !!v)
      : [dashboardAuthority];
    for (const value of values) {
      if (seen.has(value)) continue;
      seen.add(value);
      authorities.push(value);
    }
  }
  return authorities;
}

/** 既有调用名保持不变。 */
export function platformBrowserAuthorities(surface: PlatformBrowserSurface = 'management'): string[] {
  return platformTrustedAuthorities(surface);
}

/** 自建反代对外基址（BOTMUX_PUBLIC_URL）。 */
export function publicReverseProxyBaseUrl(): string | null {
  const raw = process.env.BOTMUX_PUBLIC_URL?.trim();
  if (!raw) return null;
  return raw.replace(/\/+$/, '');
}

/** 更新指定平台（缺省为主平台）的团队列表；不会重建已解绑条目或覆盖其他平台。 */
export function setPlatformTeams(
  teams: PlatformTeam[],
  platformUrl?: string,
  expected: { machineId?: string; machineToken?: string; bindingGeneration?: number } = {},
): PlatformTeam[] {
  const normalized = platformUrl === undefined ? undefined : normalizePersistedPlatformUrl(platformUrl);
  const normalizedTeams = normalizeTeams(teams) ?? [];
  return withLockedBindingState((state, parent) => {
    const targetUrl = normalized ?? primaryOf(state)?.platformUrl;
    const index = state.bindings.findIndex(binding => binding.platformUrl === targetUrl);
    if (index < 0) return [];
    const current = state.bindings[index]!;
    if ((expected.machineId !== undefined && current.machineId !== expected.machineId)
      || (expected.machineToken !== undefined && current.machineToken !== expected.machineToken)
      || (expected.bindingGeneration !== undefined
        && (current.bindingGeneration ?? 0) !== expected.bindingGeneration)) return [];
    const bindings = [...state.bindings];
    const representedUrls = new Set(state.bindings
      .filter(binding => binding.platformUrl === current.platformUrl || isReciprocalSameMachineAlias(current, binding))
      .map(binding => binding.platformUrl));
    for (let position = 0; position < bindings.length; position++) {
      const binding = bindings[position]!;
      if (representedUrls.has(binding.platformUrl)) bindings[position] = { ...binding, teams: normalizedTeams };
    }
    const primary = primaryOf(state)?.platformUrl ?? null;
    const nextRevision = state.revision + 1;
    const nextMetadataRevision = state.metadataRevision + 1;
    const data = serializeCommit({ revision: nextRevision, metadataRevision: nextMetadataRevision, primary, bindings });
    writeRevision(nextRevision);
    writeMetadataRevision(nextMetadataRevision);
    parent.writeLeaf(data, PLATFORM_BINDING_MAX_BYTES);
    return normalizedTeams;
  });
}

/**
 * Persist a server-authenticated companion without changing the binding origin
 * or identity. Stale tunnels cannot update a replacement machine/token, and an
 * unchanged registered ACK does not advance the durable revision.
 */
export function setPlatformCompanionOrigins(
  companionOrigins: readonly string[],
  platformUrl: string,
  expected: { machineId?: string; machineToken?: string; bindingGeneration?: number } = {},
): string[] {
  const normalized = normalizePersistedPlatformUrl(platformUrl);
  return withLockedBindingState((state, parent) => {
    const index = state.bindings.findIndex(binding => binding.platformUrl === normalized);
    if (index < 0) return [];
    const current = state.bindings[index]!;
    if ((expected.machineId !== undefined && current.machineId !== expected.machineId)
      || (expected.machineToken !== undefined && current.machineToken !== expected.machineToken)
      || (expected.bindingGeneration !== undefined
        && (current.bindingGeneration ?? 0) !== expected.bindingGeneration)) return [];
    const nextCompanions = normalizeCompanionOrigins(companionOrigins, current.platformUrl);
    const previousCompanions = current.companionOrigins ?? [];
    if (previousCompanions.length === nextCompanions.length
      && previousCompanions.every((origin, position) => origin === nextCompanions[position])) {
      return nextCompanions;
    }
    const bindings = [...state.bindings];
    bindings[index] = { ...current, companionOrigins: nextCompanions };
    const primary = primaryOf(state)?.platformUrl ?? null;
    const nextRevision = state.revision + 1;
    const nextMetadataRevision = state.metadataRevision + 1;
    const data = serializeCommit({ revision: nextRevision, metadataRevision: nextMetadataRevision, primary, bindings });
    writeRevision(nextRevision);
    writeMetadataRevision(nextMetadataRevision);
    parent.writeLeaf(data, PLATFORM_BINDING_MAX_BYTES);
    notifyAuthScopeChange(current, bindings[index]!);
    return nextCompanions;
  });
}

export interface PlatformSubdomainSeparatorUpdateResult {
  /** Effective value on the active origin after this call. */
  separator: PlatformSubdomainSeparator | undefined;
  /** Whether at least one binding row changed in this committed call. */
  changed: boolean;
  /** Durable redirect-repair generation visible after this call; zero means none. */
  repairRevision: number;
  /** Exact rows changed by this call; stale/replaced aliases are never included. */
  updatedPlatformUrls: string[];
}

function readPlatformOAuthRedirectRepairRevision(): number {
  const raw = readSecureHostFileSync(PLATFORM_OAUTH_REDIRECT_REPAIR_PENDING_PATH);
  if (raw === null) return 0;
  const revision = Number(raw.trim());
  if (!Number.isSafeInteger(revision) || revision < 1) {
    throw new Error('平台 OAuth 回调对账代际文件损坏');
  }
  return revision;
}

/**
 * Clear only the repair generation that actually completed. A separator change
 * landing while the remote repair was running writes a newer revision and must
 * remain pending. Binding -> pending-file lock order matches the setter.
 */
export function clearPlatformOAuthRedirectRepairThrough(throughRevision: number): number {
  if (!Number.isSafeInteger(throughRevision) || throughRevision < 0) {
    throw new Error('平台 OAuth 回调对账代际无效');
  }
  return withLockedBindingState(() => {
    const pending = readPlatformOAuthRedirectRepairRevision();
    if (pending === 0 || pending > throughRevision) return pending;
    unlinkSecureHostFileSync(PLATFORM_OAUTH_REDIRECT_REPAIR_PENDING_PATH);
    return 0;
  });
}

/**
 * Persist the server-advertised separator on the active origin, optionally
 * propagating an explicit capability-bearing value to its verified aliases.
 * Every propagated row must still match the exact identity captured when the
 * control connection started and its current reciprocal relationship.
 *
 * A changed value writes the redirect-repair revision BEFORE the binding
 * revision and leaf. A crash can therefore cause an extra idempotent repair,
 * never a committed URL change with no durable repair request.
 */
export function setPlatformSubdomainSeparator(
  separator: unknown,
  platformUrl: string,
  expected: { machineId?: string; machineToken?: string; bindingGeneration?: number } = {},
  representedBindings?: readonly PlatformBinding[],
): PlatformSubdomainSeparatorUpdateResult {
  const normalized = normalizePersistedPlatformUrl(platformUrl);
  return withLockedBindingState((state, parent) => {
    const pendingRepairRevision = readPlatformOAuthRedirectRepairRevision();
    const index = state.bindings.findIndex(binding => binding.platformUrl === normalized);
    if (index < 0) {
      return { separator: undefined, changed: false, repairRevision: pendingRepairRevision, updatedPlatformUrls: [] };
    }
    const active = state.bindings[index]!;
    if ((expected.machineId !== undefined && active.machineId !== expected.machineId)
      || (expected.machineToken !== undefined && active.machineToken !== expected.machineToken)
      || (expected.bindingGeneration !== undefined
        && (active.bindingGeneration ?? 0) !== expected.bindingGeneration)) {
      return {
        separator: active.subdomainSeparator,
        changed: false,
        repairRevision: pendingRepairRevision,
        updatedPlatformUrls: [],
      };
    }

    // Always process the active row first. The optional group is only a set of
    // expected identities; current disk state must still prove reciprocity.
    const targets = [active, ...(representedBindings ?? []).filter(binding => binding.platformUrl !== active.platformUrl)];
    const seen = new Set<string>();
    const updates = new Map<string, PlatformBinding>();
    let activeSeparator = active.subdomainSeparator;
    for (const target of targets) {
      if (seen.has(target.platformUrl)) continue;
      seen.add(target.platformUrl);
      const current = state.bindings.find(binding => binding.platformUrl === target.platformUrl);
      if (!current
        || current.machineId !== target.machineId
        || current.machineToken !== target.machineToken
        || (current.bindingGeneration ?? 0) !== (target.bindingGeneration ?? 0)
        || (current.platformUrl !== active.platformUrl && !isReciprocalSameMachineAlias(active, current))) {
        continue;
      }
      const nextSeparator = normalizePlatformSubdomainSeparator(separator, current.platformUrl);
      if (current.platformUrl === active.platformUrl) activeSeparator = nextSeparator;
      if (current.subdomainSeparator === nextSeparator) continue;
      const updated: PlatformBinding = { ...current };
      if (nextSeparator) updated.subdomainSeparator = nextSeparator;
      else delete updated.subdomainSeparator;
      updates.set(current.platformUrl, updated);
    }

    if (updates.size === 0) {
      return {
        separator: activeSeparator,
        changed: false,
        repairRevision: pendingRepairRevision,
        updatedPlatformUrls: [],
      };
    }
    const bindings = state.bindings.map(binding => updates.get(binding.platformUrl) ?? binding);
    const primary = primaryOf(state)?.platformUrl ?? null;
    const nextRevision = state.revision + 1;
    const nextMetadataRevision = state.metadataRevision + 1;
    const data = serializeCommit({ revision: nextRevision, metadataRevision: nextMetadataRevision, primary, bindings });
    // Write-ahead: if any later write fails, the next ACK still exposes this
    // durable repair request instead of silently losing the OAuth follow-up.
    writeSecureHostFileSync(PLATFORM_OAUTH_REDIRECT_REPAIR_PENDING_PATH, `${nextRevision}\n`);
    writeRevision(nextRevision);
    writeMetadataRevision(nextMetadataRevision);
    parent.writeLeaf(data, PLATFORM_BINDING_MAX_BYTES);
    return {
      separator: activeSeparator,
      changed: true,
      repairRevision: nextRevision,
      updatedPlatformUrls: [...updates.keys()],
    };
  });
}

/**
 * Read durable pending remote-unbound deletions. A missing file is an empty
 * set; an existing but unreadable/corrupt file throws so authority consumers
 * can fail closed instead of silently dropping revocations.
 */
export function readPendingPlatformRemovals(): PendingPlatformRemoval[] {
  const raw = readSecureHostFileSync(PLATFORM_PENDING_REMOVALS_PATH, PLATFORM_BINDING_MAX_BYTES);
  return parsePendingPlatformRemovals(raw);
}

function normalizePendingRemoval(raw: unknown): PendingPlatformRemoval {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new Error('平台待删除记录文件损坏');
  const record = raw as Record<string, unknown>;
  if (typeof record.platformUrl !== 'string'
    || typeof record.machineId !== 'string' || !record.machineId.trim()
    || typeof record.machineToken !== 'string' || !record.machineToken) {
    throw new Error('平台待删除记录文件损坏');
  }
  try {
    const requestMachineId = record.requestMachineId === undefined
      ? undefined
      : typeof record.requestMachineId === 'string' && record.requestMachineId.trim()
        ? record.requestMachineId.trim()
        : null;
    if (requestMachineId === null) throw new Error('平台待删除记录文件损坏');
    if (record.bindingGeneration !== undefined
      && (typeof record.bindingGeneration !== 'number' || !Number.isSafeInteger(record.bindingGeneration)
        || record.bindingGeneration < 1)) throw new Error('平台待删除记录文件损坏');
    const identity = {
      platformUrl: normalizePersistedPlatformUrl(record.platformUrl),
      machineId: record.machineId.trim(),
      machineToken: record.machineToken,
      ...(record.bindingGeneration !== undefined ? { bindingGeneration: record.bindingGeneration } : {}),
      ...(requestMachineId !== undefined ? { requestMachineId } : {}),
    };
    let group: Pick<PendingPlatformRemoval, 'groupId' | 'groupSource'> = {};
    if (record.groupId !== undefined || record.groupSource !== undefined) {
      const source = record.groupSource;
      if (typeof record.groupId !== 'string' || !/^[A-Za-z0-9_-]{1,128}$/.test(record.groupId)
        || !source || typeof source !== 'object' || Array.isArray(source)) {
        throw new Error('平台待删除记录文件损坏');
      }
      const value = source as Record<string, unknown>;
      if (typeof value.platformUrl !== 'string'
        || typeof value.machineId !== 'string' || !value.machineId.trim()
        || typeof value.machineToken !== 'string' || !value.machineToken) {
        throw new Error('平台待删除记录文件损坏');
      }
      if (value.bindingGeneration !== undefined
        && (typeof value.bindingGeneration !== 'number' || !Number.isSafeInteger(value.bindingGeneration)
          || value.bindingGeneration < 1)) throw new Error('平台待删除记录文件损坏');
      group = {
        groupId: record.groupId,
        groupSource: {
          platformUrl: normalizePersistedPlatformUrl(value.platformUrl),
          machineId: value.machineId.trim(),
          machineToken: value.machineToken,
          ...(value.bindingGeneration !== undefined ? { bindingGeneration: value.bindingGeneration } : {}),
        },
      };
    }
    if (record.removalId === undefined) {
      if (group.groupId) throw new Error('平台待删除记录文件损坏');
      // R3 v1 rows had only an identity triple. A deterministic migration ID
      // lets their cleanup coexist with newer revocation generations.
      const digest = createHash('sha256').update(JSON.stringify([
        identity.platformUrl, identity.machineId, identity.machineToken, identity.requestMachineId ?? null,
      ])).digest('base64url');
      return { removalId: `legacy-${digest}`, ...identity };
    }
    if (typeof record.removalId !== 'string' || !/^[A-Za-z0-9_-]{1,128}$/.test(record.removalId)) {
      throw new Error('平台待删除记录文件损坏');
    }
    return { removalId: record.removalId, ...identity, ...group };
  } catch (error) {
    if (error instanceof Error && error.message === '平台待删除记录文件损坏') throw error;
    throw new Error('平台待删除记录文件损坏', { cause: error });
  }
}

function pendingRemovalKey(item: PendingPlatformRemoval): string {
  return item.removalId;
}

function samePendingIdentity(left: PendingPlatformRemoval, right: PendingPlatformRemoval): boolean {
  return left.platformUrl === right.platformUrl
    && left.machineId === right.machineId
    && left.machineToken === right.machineToken
    && (left.bindingGeneration ?? 0) === (right.bindingGeneration ?? 0)
    && left.requestMachineId === right.requestMachineId
    && left.groupId === right.groupId
    && left.groupSource?.platformUrl === right.groupSource?.platformUrl
    && left.groupSource?.machineId === right.groupSource?.machineId
    && left.groupSource?.machineToken === right.groupSource?.machineToken
    && (left.groupSource?.bindingGeneration ?? 0) === (right.groupSource?.bindingGeneration ?? 0);
}

function parsePendingPlatformRemovals(raw: string | null): PendingPlatformRemoval[] {
  if (raw === null) return [];
  let value: unknown;
  try {
    value = JSON.parse(raw);
  } catch (error) {
    throw new Error('平台待删除记录文件损坏', { cause: error });
  }
  if (!value || typeof value !== 'object' || Array.isArray(value)
    || (value as { version?: unknown }).version !== 1
    || !Array.isArray((value as { items?: unknown }).items)) {
    throw new Error('平台待删除记录文件损坏');
  }
  const result: PendingPlatformRemoval[] = [];
  const seen = new Map<string, PendingPlatformRemoval>();
  for (const entry of (value as { items: unknown[] }).items) {
    const item = normalizePendingRemoval(entry);
    const key = pendingRemovalKey(item);
    const previous = seen.get(key);
    if (previous) {
      if (!samePendingIdentity(previous, item)) throw new Error('平台待删除记录文件损坏');
      continue;
    }
    seen.set(key, item);
    result.push(item);
  }
  return result;
}

function serializePendingPlatformRemovals(items: PendingPlatformRemoval[]): string {
  const data = `${JSON.stringify({ version: 1, items }, null, 2)}\n`;
  if (Buffer.byteLength(data, 'utf8') > PLATFORM_BINDING_MAX_BYTES) {
    throw new Error('平台待删除记录超过存储上限，本次未写入');
  }
  return data;
}

/** Atomically add a whole revocation group with one read-modify-write commit. */
export function addPendingPlatformRemovals(input: readonly PendingPlatformRemovalInput[]): number {
  const normalized = input.map(item => normalizePendingRemoval(item));
  return withSecureHostParentSync(PLATFORM_PENDING_REMOVALS_PATH, parent => parent.withLeafLock(() => {
    const items = parsePendingPlatformRemovals(parent.readLeaf(PLATFORM_BINDING_MAX_BYTES));
    const byKey = new Map(items.map(item => [pendingRemovalKey(item), item]));
    let added = 0;
    for (const item of normalized) {
      const key = pendingRemovalKey(item);
      const existing = byKey.get(key);
      if (existing) {
        if (samePendingIdentity(existing, item)) continue;
        if (existing.requestMachineId === undefined && item.requestMachineId !== undefined
          && samePendingIdentity({ ...existing, requestMachineId: item.requestMachineId }, item)) {
          // A legacy delete may learn its exact pending request alias only from
          // PlatformPendingCleanupError. Enrich that one field without changing
          // the operation ID, group source, or any identity/credential field.
          byKey.set(key, item);
          added += 1;
          continue;
        }
        throw new Error('平台待删除记录代际冲突');
      }
      // Validate every row before the single leaf write: no partial group can
      // become visible if a later row conflicts or serialization exceeds limits.
      byKey.set(key, item);
      added += 1;
    }
    if (added > 0) parent.writeLeaf(serializePendingPlatformRemovals([...byKey.values()]), PLATFORM_BINDING_MAX_BYTES);
    return added;
  }));
}

/** Add one exact revoked identity under the same cross-process leaf lock used
 * for the read-modify-write, preserving records owned by other dashboards. */
export function addPendingPlatformRemoval(item: PendingPlatformRemovalInput): boolean {
  return addPendingPlatformRemovals([item]) > 0;
}

/** Remove only the operation generation whose conditional delete has settled.
 * Same-identity rebinds create new IDs that an old cleanup cannot erase. */
export function removePendingPlatformRemoval(item: PendingPlatformRemovalInput): boolean {
  const normalized = normalizePendingRemoval(item);
  return withSecureHostParentSync(PLATFORM_PENDING_REMOVALS_PATH, parent => parent.withLeafLock(() => {
    const items = parsePendingPlatformRemovals(parent.readLeaf(PLATFORM_BINDING_MAX_BYTES));
    const existing = items.find(candidate => pendingRemovalKey(candidate) === pendingRemovalKey(normalized));
    if (!existing) return false;
    if (!samePendingIdentity(existing, normalized)) throw new Error('平台待删除记录代际冲突');
    const remaining = items.filter(candidate => pendingRemovalKey(candidate) !== pendingRemovalKey(normalized));
    if (remaining.length === 0) parent.removeLeaf(PLATFORM_BINDING_MAX_BYTES);
    else parent.writeLeaf(serializePendingPlatformRemovals(remaining), PLATFORM_BINDING_MAX_BYTES);
    return true;
  }));
}

interface PendingMachineIdsParseResult {
  entries: Record<string, string>;
  /** Retired request lineage for each pending generation; cleared with that pending row. */
  retired: Record<string, string[]>;
  corrupt: boolean;
}

function parsePendingMachineIds(raw: string | null): PendingMachineIdsParseResult {
  if (raw === null) return { entries: {}, retired: {}, corrupt: false };
  let value: unknown;
  try {
    value = JSON.parse(raw);
  } catch {
    return { entries: {}, retired: {}, corrupt: true };
  }
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    return { entries: {}, retired: {}, corrupt: true };
  }
  const record = value as Record<string, unknown>;
  if (record.version !== 1 || !record.entries || typeof record.entries !== 'object' || Array.isArray(record.entries)) {
    return { entries: {}, retired: {}, corrupt: true };
  }
  const entries: Record<string, string> = {};
  const retired: Record<string, string[]> = {};
  let corrupt = false;
  for (const [rawUrl, rawMachineId] of Object.entries(record.entries as Record<string, unknown>)) {
    if (typeof rawMachineId !== 'string') {
      corrupt = true;
      continue;
    }
    const machineId = rawMachineId.trim();
    if (!machineId) {
      corrupt = true;
      continue;
    }
    try {
      const normalized = normalizePersistedPlatformUrl(rawUrl);
      if (normalized !== rawUrl) corrupt = true;
      entries[normalized] = machineId;
    } catch {
      corrupt = true;
    }
  }
  if (record.retired !== undefined) {
    if (!record.retired || typeof record.retired !== 'object' || Array.isArray(record.retired)) {
      corrupt = true;
    } else {
      for (const [rawUrl, rawIds] of Object.entries(record.retired as Record<string, unknown>)) {
        if (!Array.isArray(rawIds)) {
          corrupt = true;
          continue;
        }
        const ids: string[] = [];
        for (const rawId of rawIds) {
          if (typeof rawId !== 'string' || !rawId.trim()) {
            corrupt = true;
            continue;
          }
          const id = rawId.trim();
          if (!ids.includes(id)) ids.push(id);
        }
        try {
          const normalized = normalizePersistedPlatformUrl(rawUrl);
          if (normalized !== rawUrl) corrupt = true;
          if (ids.length > 0) retired[normalized] = ids;
        } catch {
          corrupt = true;
        }
      }
    }
  }
  return { entries, retired, corrupt };
}

function serializePendingMachineIds(
  entries: Record<string, string>,
  retired: Record<string, string[]> = {},
): string {
  const data = `${JSON.stringify({
    version: 1,
    entries,
    ...(Object.keys(retired).length > 0 ? { retired } : {}),
  }, null, 2)}\n`;
  if (Buffer.byteLength(data, 'utf8') > PLATFORM_BINDING_MAX_BYTES) {
    throw new Error(`平台待完成绑定状态超过 ${PLATFORM_BINDING_MAX_BYTES} 字节上限，本次未写入`);
  }
  return data;
}

function pendingMachineIdFileExists(): boolean {
  try {
    lstatSync(PLATFORM_PENDING_MACHINE_ID_PATH);
    return true;
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === 'ENOENT' || code === 'ENOTDIR') return false;
    return true;
  }
}

/**
 * Durably allocate or reuse a per-platform pending machineId BEFORE sending
 * network bind requests so retries after crashes/timeouts stay idempotent.
 * Recovers cleanly from corrupt/truncated JSON while still failing closed on
 * unsafe host-authority shapes (symlinks, non-0600 modes).
 */
export function ensurePendingPlatformMachineId(
  platformUrl: string,
  generate?: () => string,
): string {
  const normalized = normalizePlatformUrl(platformUrl);
  return withSecureHostParentSync(PLATFORM_PENDING_MACHINE_ID_PATH, parent => parent.withLeafLock(() => {
    const { entries, retired, corrupt } = parsePendingMachineIds(parent.readLeaf(PLATFORM_BINDING_MAX_BYTES));
    if (Object.prototype.hasOwnProperty.call(entries, normalized)) {
      if (corrupt) {
        parent.writeLeaf(serializePendingMachineIds(entries, retired), PLATFORM_BINDING_MAX_BYTES);
      }
      return entries[normalized]!;
    }
    const machineId = (generate ? generate() : randomBytes(8).toString('hex')).trim();
    if (!machineId) throw new Error('生成的机器 ID 不能为空');
    if ((retired[normalized] ?? []).includes(machineId)) {
      throw new Error('新机器 ID 已在平台停用，未复用旧代际；请重新执行 bind');
    }
    entries[normalized] = machineId;
    parent.writeLeaf(serializePendingMachineIds(entries, retired), PLATFORM_BINDING_MAX_BYTES);
    return machineId;
  }));
}

/** Read the durable retired lineage attached to a platform's pending generation. */
export function readRetiredPlatformMachineIds(platformUrl: string): string[] {
  const normalized = normalizePlatformUrl(platformUrl);
  const raw = readSecureHostFileSync(PLATFORM_PENDING_MACHINE_ID_PATH, PLATFORM_BINDING_MAX_BYTES);
  return [...(parsePendingMachineIds(raw).retired[normalized] ?? [])];
}

/**
 * Resolve the stable machineId for a platform atomically across BOTH the
 * committed binding store and the pre-request pending store.
 *
 * The read-and-allocate runs inside the same `platform.json` leaf lock that
 * serializes {@link upsertPlatformBinding} commits. Without that critical
 * section a concurrent bind could commit its binding and clear the pending
 * entry between a caller's "read existing" and its pending allocation, making
 * the late caller mint a second machineId. A committed binding always wins.
 */
export function resolvePendingPlatformMachineId(
  platformUrl: string,
  generate?: () => string,
): string {
  const normalized = normalizePlatformUrl(platformUrl);
  return withLockedBindingState(state => {
    const committed = state.bindings.find(binding => binding.platformUrl === normalized);
    if (committed?.machineId) return committed.machineId;
    return ensurePendingPlatformMachineId(normalized, generate);
  });
}

/**
 * Rotate one platform's request identity and invalidate every earlier approval.
 * The committed binding stays intact until a later approval replaces it through
 * upsertPlatformBinding. The returned revision is mandatory for that commit:
 * advancing the durable tombstone here is what prevents an old session's late
 * approval from overwriting the rotated identity or clearing its pending row.
 *
 * `expectedMachineId` describes the REQUEST pending ID, never the committed ID.
 * After a process died between rotation and approval, a later ordinary bind can
 * observe the committed retired ID again; `reuseDifferentPending` then adopts
 * the already-rotated pending generation instead of minting or overwriting one.
 * Explicit --fresh omits that option and always generates a different ID.
 * Lock order remains binding -> pending everywhere.
 */
export function rotatePendingPlatformMachineId(
  platformUrl: string,
  generate?: () => string,
  opts: {
    expectedMachineId?: string;
    expectedRevision?: number;
    reuseDifferentPending?: boolean;
    /** Persist the request ID whose terminal machine_retired caused this rotation. */
    retiredMachineId?: string;
    /** Only tombstone the current pending ID; do not allocate or adopt a successor. */
    recordRetiredOnly?: boolean;
  } = {},
): { machineId: string; revision: number } {
  const normalized = normalizePlatformUrl(platformUrl);
  return withLockedBindingState(state => {
    if (opts.expectedRevision !== undefined && state.revision !== opts.expectedRevision) {
      throw new Error('平台绑定状态已在 URL 登录期间变化；本次未轮换机器 ID，请重新执行 bind');
    }
    const committed = state.bindings.find(binding => binding.platformUrl === normalized);
    return withSecureHostParentSync(PLATFORM_PENDING_MACHINE_ID_PATH, parent => parent.withLeafLock(() => {
      const { entries, retired } = parsePendingMachineIds(parent.readLeaf(PLATFORM_BINDING_MAX_BYTES));
      const pending = Object.prototype.hasOwnProperty.call(entries, normalized)
        ? entries[normalized]
        : undefined;
      const retiredIds = retired[normalized] ?? [];
      // A committed request alias can survive only as a failed post-commit
      // cleanup. Neither it nor an explicitly retired pending ID is evidence
      // of a newer viable generation.
      const pendingIsCommittedRequestAlias = pending !== undefined
        && committed?.requestMachineId !== undefined
        && pending === committed.requestMachineId;
      const pendingIsRetired = pending !== undefined && retiredIds.includes(pending);
      const recordRetiredOnly = opts.recordRetiredOnly === true;
      if (recordRetiredOnly && (pending === undefined || pending !== opts.expectedMachineId)) {
        throw new Error('平台待完成绑定的机器 ID 已变化；本次未记录旧代际，请重新执行 bind');
      }
      const adoptPending = !recordRetiredOnly && opts.reuseDifferentPending === true && pending !== undefined
        && pending !== opts.expectedMachineId
        && !pendingIsCommittedRequestAlias
        && !pendingIsRetired;
      let machineId: string;
      if (recordRetiredOnly) {
        machineId = pending!;
      } else if (adoptPending) {
        machineId = pending;
      } else {
        if (opts.expectedMachineId !== undefined && pending !== undefined
          && pending !== opts.expectedMachineId
          && !pendingIsCommittedRequestAlias
          && !pendingIsRetired) {
          throw new Error('平台待完成绑定的机器 ID 已变化；本次未覆盖新代际，请使用 --fresh 重试');
        }
        machineId = (generate ? generate() : randomBytes(8).toString('hex')).trim();
        if (!machineId) throw new Error('生成的机器 ID 不能为空');
        if (machineId === committed?.machineId || machineId === committed?.requestMachineId
          || machineId === pending || retiredIds.includes(machineId)) {
          throw new Error('新机器 ID 与旧 ID 相同，未发起轮换；请重新执行 bind');
        }
      }
      if (opts.retiredMachineId) {
        const retiredMachineId = opts.retiredMachineId.trim();
        if (retiredMachineId && !retiredIds.includes(retiredMachineId)) {
          retired[normalized] = [...retiredIds, retiredMachineId];
        }
      }
      if (!adoptPending) entries[normalized] = machineId;
      const data = serializePendingMachineIds(entries, retired);
      const nextRevision = state.revision + 1;
      // Write-ahead invalidation comes first. A crash before the pending write
      // can require another bind, but can never let a pre-rotation approval land.
      writeRevision(nextRevision);
      // Pending identity and its retired lineage share one atomic leaf write,
      // including when an already-rotated pending generation is adopted.
      parent.writeLeaf(data, PLATFORM_BINDING_MAX_BYTES);
      return { machineId, revision: nextRevision };
    }));
  });
}

/**
 * Clear one platform's pending machineId (or all when platformUrl is omitted).
 *
 * When `expectedMachineId` is supplied for a single-URL clear, the entry is
 * deleted only if it still holds that exact id. This is the generation guard
 * for a stale bind-completion cleanup: an old attempt must never remove a
 * newer generation's pending allocation. Omit it for an explicit unbind that
 * has already advanced the generation tombstone.
 */
export function clearPendingPlatformMachineId(
  platformUrl?: string,
  expectedMachineId?: string,
): boolean {
  let normalized: string | undefined;
  if (platformUrl !== undefined) {
    try {
      normalized = normalizePersistedPlatformUrl(platformUrl);
    } catch {
      return false;
    }
  }
  if (!pendingMachineIdFileExists()) return false;
  return withSecureHostParentSync(PLATFORM_PENDING_MACHINE_ID_PATH, parent => parent.withLeafLock(() => {
    if (normalized === undefined) {
      return parent.removeLeaf(PLATFORM_BINDING_MAX_BYTES);
    }
    const raw = parent.readLeaf(PLATFORM_BINDING_MAX_BYTES);
    if (raw === null) return false;
    const { entries, retired, corrupt } = parsePendingMachineIds(raw);
    const current = Object.prototype.hasOwnProperty.call(entries, normalized) ? entries[normalized]! : undefined;
    const hasRetired = Object.prototype.hasOwnProperty.call(retired, normalized);
    const isEmpty = (): boolean => Object.keys(entries).length === 0 && Object.keys(retired).length === 0;
    if (expectedMachineId !== undefined) {
      // Conditional cleanup from a bind completion. A missing or mismatched
      // entry belongs to a newer generation and must be preserved.
      if (current === undefined || current !== expectedMachineId) return false;
      delete entries[normalized];
      delete retired[normalized];
      if (isEmpty()) {
        parent.removeLeaf(PLATFORM_BINDING_MAX_BYTES);
      } else {
        parent.writeLeaf(serializePendingMachineIds(entries, retired), PLATFORM_BINDING_MAX_BYTES);
      }
      return true;
    }
    const hadEntry = current !== undefined || hasRetired;
    delete entries[normalized];
    delete retired[normalized];
    if (isEmpty()) {
      parent.removeLeaf(PLATFORM_BINDING_MAX_BYTES);
      return hadEntry;
    }
    if (hadEntry || corrupt) {
      parent.writeLeaf(serializePendingMachineIds(entries, retired), PLATFORM_BINDING_MAX_BYTES);
    }
    return hadEntry;
  }));
}

export interface PendingPlatformOAuthCleanup {
  platformUrl: string;
  machineId: string;
  configuredBase: string;
}

function parsePendingOAuthCleanup(raw: string | null): PendingPlatformOAuthCleanup[] {
  if (raw === null) return [];
  let value: unknown;
  try { value = JSON.parse(raw); } catch { throw new Error('平台 OAuth 回调清理记录损坏'); }
  if (!value || typeof value !== 'object' || Array.isArray(value)
    || (value as { version?: unknown }).version !== 1
    || !Array.isArray((value as { items?: unknown }).items)) {
    throw new Error('平台 OAuth 回调清理记录损坏');
  }
  const result: PendingPlatformOAuthCleanup[] = [];
  const seen = new Set<string>();
  for (const entry of (value as { items: unknown[] }).items) {
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) throw new Error('平台 OAuth 回调清理记录损坏');
    const item = entry as Record<string, unknown>;
    if (typeof item.platformUrl !== 'string' || typeof item.machineId !== 'string'
      || !item.machineId.trim() || typeof item.configuredBase !== 'string') {
      throw new Error('平台 OAuth 回调清理记录损坏');
    }
    const configuredBase = item.configuredBase.trim().replace(/\/+$/, '');
    try {
      const callback = new URL(configuredBase);
      if ((callback.protocol !== 'https:' && callback.protocol !== 'http:')
        || callback.username || callback.password || callback.pathname !== '/'
        || callback.search || callback.hash) throw new Error('invalid');
    } catch {
      throw new Error('平台 OAuth 回调清理记录损坏');
    }
    const normalized: PendingPlatformOAuthCleanup = {
      platformUrl: normalizePersistedPlatformUrl(item.platformUrl),
      machineId: item.machineId.trim(),
      configuredBase,
    };
    const key = JSON.stringify(normalized);
    if (!seen.has(key)) {
      seen.add(key);
      result.push(normalized);
    }
  }
  return result;
}

function serializePendingOAuthCleanup(items: readonly PendingPlatformOAuthCleanup[]): string {
  const data = `${JSON.stringify({ version: 1, items }, null, 2)}\n`;
  if (Buffer.byteLength(data, 'utf8') > PLATFORM_BINDING_MAX_BYTES) {
    throw new Error('平台 OAuth 回调清理记录超过存储上限');
  }
  return data;
}

export function readPendingPlatformOAuthCleanup(): PendingPlatformOAuthCleanup[] {
  return withLockedBindingState(() => parsePendingOAuthCleanup(
    readSecureHostFileSync(PLATFORM_PENDING_OAUTH_CLEANUP_PATH, PLATFORM_BINDING_MAX_BYTES),
  ));
}

/** Remove only the exact saved-base cleanup(s) whose config write succeeded. */
export function clearPendingPlatformOAuthCleanup(configuredBase: string, platformUrl?: string): void {
  const normalizedBase = configuredBase.trim().replace(/\/+$/, '');
  const normalizedUrl = platformUrl === undefined ? undefined : normalizePersistedPlatformUrl(platformUrl);
  withLockedBindingState(() => {
    const before = parsePendingOAuthCleanup(
      readSecureHostFileSync(PLATFORM_PENDING_OAUTH_CLEANUP_PATH, PLATFORM_BINDING_MAX_BYTES),
    );
    const remaining = before.filter(item => item.configuredBase !== normalizedBase
      || (normalizedUrl !== undefined && item.platformUrl !== normalizedUrl));
    if (remaining.length === before.length) return;
    if (remaining.length === 0) {
      unlinkSecureHostFileSync(PLATFORM_PENDING_OAUTH_CLEANUP_PATH);
      return;
    }
    writeSecureHostFileSync(
      PLATFORM_PENDING_OAUTH_CLEANUP_PATH,
      serializePendingOAuthCleanup(remaining),
      PLATFORM_BINDING_MAX_BYTES,
    );
  });
}

export type PlatformUnbindScope =
  | { mode: 'all' }
  | { mode: 'url'; url: string }
  | { mode: 'sole' };

export type PlatformUnbindOutcome =
  | { kind: 'multiple'; bindings: PlatformBinding[] }
  | { kind: 'all'; removed: PlatformBinding[]; pendingCleared: boolean }
  | { kind: 'removed'; platformUrl: string; removed: PlatformBinding[]; pendingCleared: boolean }
  | { kind: 'pending-only'; platformUrl: string | null; pendingCleared: boolean }
  | { kind: 'empty' };

/** Snapshot the pending store for the invalidation decision; never throws on corrupt content. */
function inspectPendingForUnbind(normalizedUrl: string | undefined): {
  fileExists: boolean;
  relevant: boolean;
} {
  if (!pendingMachineIdFileExists()) return { fileExists: false, relevant: false };
  let raw: string | null;
  try {
    raw = readSecureHostFileSync(PLATFORM_PENDING_MACHINE_ID_PATH, PLATFORM_BINDING_MAX_BYTES);
  } catch {
    // Unsafe host shape (symlink/0644): fail closed as relevant so the generation
    // is advanced; the subsequent clear re-raises for the caller to surface.
    return { fileExists: true, relevant: true };
  }
  const { entries, retired, corrupt } = parsePendingMachineIds(raw);
  if (normalizedUrl === undefined) {
    return { fileExists: true, relevant: corrupt || Object.keys(entries).length > 0 || Object.keys(retired).length > 0 };
  }
  return {
    fileExists: true,
    relevant: corrupt || Object.prototype.hasOwnProperty.call(entries, normalizedUrl)
      || Object.prototype.hasOwnProperty.call(retired, normalizedUrl),
  };
}

/**
 * Atomically perform a CLI unbind,收口 three writes that must agree:
 * committed-binding deletion, pending machineId cleanup, and generation
 * revision advance.
 *
 * Everything runs inside the single `platform.json` leaf lock. The revision
 * tombstone is persisted BEFORE either delete (write-ahead), so a crash at any
 * point leaves the generation invalidated and the operation retryable: the
 * dangerous half-state "pending removed but revision not advanced" is
 * structurally unreachable. A corrupt pending record still invalidates the
 * generation rather than being silently ignored.
 *
 * `sole` preserves the multi-platform guard under the lock: >1 bindings yields
 * `multiple` without mutating; 1 removes that binding; 0 clears orphan pending.
 */
export function unbindPlatformAtomic(scope: PlatformUnbindScope, oauthRedirectBase?: string): PlatformUnbindOutcome {
  let requestedUrl: string | undefined;
  if (scope.mode === 'url') requestedUrl = normalizePersistedPlatformUrl(scope.url);

  return withLockedBindingState((state, parent) => {
    if (scope.mode === 'sole' && state.bindings.length > 1) {
      return { kind: 'multiple', bindings: state.bindings };
    }

    const removeAll = scope.mode === 'all'
      || (scope.mode === 'sole' && state.bindings.length === 0);
    // For `sole` with exactly one binding, target that binding's URL.
    const normalizedUrl = scope.mode === 'url'
      ? requestedUrl
      : (!removeAll && scope.mode === 'sole' ? state.bindings[0]!.platformUrl : undefined);

    const removed = removeAll
      ? [...state.bindings]
      : state.bindings.filter(binding => binding.platformUrl === normalizedUrl);
    const remaining = removeAll
      ? []
      : state.bindings.filter(binding => binding.platformUrl !== normalizedUrl);
    const hasBinding = removed.length > 0;

    const configuredBase = oauthRedirectBase?.trim().replace(/\/+$/, '');
    if (configuredBase) {
      const pendingOAuth = parsePendingOAuthCleanup(
        readSecureHostFileSync(PLATFORM_PENDING_OAUTH_CLEANUP_PATH, PLATFORM_BINDING_MAX_BYTES),
      );
      const byKey = new Map(pendingOAuth.map(item => [JSON.stringify(item), item] as const));
      for (const binding of removed) {
        if (!platformHistoricalMachineBaseUrlsForBinding(binding).includes(configuredBase)) continue;
        const item: PendingPlatformOAuthCleanup = {
          platformUrl: binding.platformUrl,
          machineId: binding.machineId,
          configuredBase,
        };
        byKey.set(JSON.stringify(item), item);
      }
      if (byKey.size !== pendingOAuth.length) {
        // Exact identity/base write-ahead happens before the generation tombstone
        // and any delete, so even a crash before mergeGlobalConfig stays retryable.
        writeSecureHostFileSync(
          PLATFORM_PENDING_OAUTH_CLEANUP_PATH,
          serializePendingOAuthCleanup([...byKey.values()]),
          PLATFORM_BINDING_MAX_BYTES,
        );
      }
    }

    const pendingScopeUrl = removeAll ? undefined : normalizedUrl;
    const pending = inspectPendingForUnbind(pendingScopeUrl);

    // Explicit --all always invalidates (historical behaviour). For a targeted /
    // sole unbind, invalidate when a binding or relevant pending record exists.
    const invalidate = scope.mode === 'all' || hasBinding || pending.relevant;

    // Write-ahead generation tombstone before any deletion.
    const nextRevision = state.revision + 1;
    if (invalidate) writeRevision(nextRevision);

    if (hasBinding) {
      const previousPrimary = primaryOf(state);
      if (remaining.length === 0) {
        parent.removeLeaf(PLATFORM_BINDING_MAX_BYTES);
        clearPlatformClientDefaults();
      } else {
        const primary = previousPrimary && remaining.some(b => b.platformUrl === previousPrimary.platformUrl)
          ? previousPrimary.platformUrl
          : remaining[0]!.platformUrl;
        const nextPrimary = remaining.find(binding => binding.platformUrl === primary)!;
        if (!sameIdentity(previousPrimary, nextPrimary)) clearPlatformClientDefaultsForRebind();
        const data = serializeCommit({ revision: nextRevision, metadataRevision: state.metadataRevision, primary, bindings: remaining });
        parent.writeLeaf(data, PLATFORM_BINDING_MAX_BYTES);
      }
    }

    // Clear pending after the revision is durable. Nested pending lock; lock
    // order is always binding -> pending (no reverse nesting exists).
    const pendingCleared = clearPendingPlatformMachineId(pendingScopeUrl);

    if (scope.mode === 'all') {
      return { kind: 'all', removed, pendingCleared };
    }
    if (hasBinding) {
      return {
        kind: 'removed',
        platformUrl: normalizedUrl ?? removed[0]!.platformUrl,
        removed,
        pendingCleared,
      };
    }
    if (invalidate) {
      return { kind: 'pending-only', platformUrl: normalizedUrl ?? null, pendingCleared };
    }
    return { kind: 'empty' };
  });
}
