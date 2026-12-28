import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import { lstatSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { readSecureHostFileSync, withSecureHostParentSync } from '../platform/secure-host-file.js';
import { isCoreOnlyProcess } from './runtime-mode.js';

const DOMAIN = 'botmux.dispatch-report-binding.v1';

export const DISPATCH_REPORT_REGISTER_ROUTE = '/api/report-relay/register';
export const DISPATCH_REPORT_REGISTER_MAX_BYTES = 64 * 1024;
export const DISPATCH_REPORT_CONTINUE_ROUTE = '/api/report-relay/continue';

/** Imported workstreams bind reporting authority to one observed source
 * lifetime. These fields must be signed, never taken from the mutable registry
 * entry beside the binding. Legacy dispatch bindings deliberately omit them. */
export interface DispatchReportAttachment {
  sourceSessionId: string;
  sourceLarkAppId: string;
  ownerKey: string;
  sourceRouteRevision: number;
  revision: number;
  state: 'pending' | 'active' | 'moved' | 'closed' | 'unknown';
  reportCapability: 'verified' | 'manual' | 'unavailable';
}

export interface DispatchReportBindingPayload {
  domain: typeof DOMAIN;
  dispatchRoot: string;
  targetLarkAppId: string;
  targetSessionId: string;
  targetChatId?: string;
  targetScope?: 'thread' | 'chat';
  sourceName: string;
  issuedAt: string;
  /** 单项目直投范围由来源宿主签发，执行端不能改写落点。 */
  reply?: { rootMessageId: string; sourceTurnId: string; reporterLarkAppId: string };
  /** Owner of the dedicated cross-chat workstream, frozen at seed creation. */
  taskOwner?: { openId: string; receivingAppId: string; receivingChatId: string; consentMessageId?: string };
  attachment?: DispatchReportAttachment;
}

export interface SignedDispatchReportBinding {
  payload: DispatchReportBindingPayload;
  signature: string;
}

/**
 * dispatch report 的宿主密钥位置。
 *
 * 普通 fleet 保持历史位置：`<botmuxHome>/.dashboard-secret.report-binding`，使同一
 * fleet 的各 bot dataDir 共享一个签名域。core-only 的 stateDir 可以是任意显式绝对目录
 * （例如 `/tmp/<isolated-state>`）；若仍取其 parent，会把密钥落到 `/tmp` 这类非当前
 * 用户目录，严格宿主凭证校验应当且会拒绝。因此 core-only 将密钥限定在自己的 stateDir，
 * 不读取或修改同 HOME fleet 的共享密钥。
 */
export function dispatchReportBindingSecretPath(
  dataDir: string,
  options: { coreOnly?: boolean } = {},
): string {
  const coreOnly = options.coreOnly ?? isCoreOnlyProcess();
  return coreOnly
    ? join(dataDir, '.dashboard-secret.report-binding')
    : join(dirname(dataDir), '.dashboard-secret.report-binding');
}

/**
 * 读取 dispatch-report 宿主密钥，必要时为旧 core-only state-dir 做一次安全迁移。
 *
 * 历史 core-only 把密钥放在 `dirname(dataDir)`；新路径改为 dataDir 内，避免显式
 * `/tmp/<state>` 时写到共享 `/tmp`。为了保留已经签发的 report binding，新路径缺失
 * 时只迁移通过 secure-host-file 校验的旧叶子。旧路径缺失则创建新密钥；旧路径不安全
 * 时抛错，绝不为了兼容读取、删除或覆盖可疑凭证。
 */
export function loadOrCreateDispatchReportBindingSecret(
  dataDir: string,
  options: { coreOnly?: boolean } = {},
): string {
  const coreOnly = options.coreOnly ?? isCoreOnlyProcess();
  const currentPath = dispatchReportBindingSecretPath(dataDir, { coreOnly });
  return withSecureHostParentSync(currentPath, (parent) => parent.withLeafLock(() => {
    const current = parent.readLeaf(256)?.trim();
    if (current) return current;

    if (coreOnly) {
      const legacyPath = join(dirname(dataDir), '.dashboard-secret.report-binding');
      // Do not run the strict legacy-parent check merely to discover a missing
      // leaf. An explicit state dir may be a direct child of sticky /tmp: that
      // parent is intentionally unsuitable for a credential, but its absence
      // must not prevent a new credential from being created inside stateDir.
      // If the legacy leaf exists, keep the strict reader: a symlink, unsafe
      // mode, or untrusted parent is an ambiguous authority and fails closed.
      let legacyPresent = false;
      try {
        lstatSync(legacyPath);
        legacyPresent = true;
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err;
      }
      if (legacyPresent) {
        const legacy = readSecureHostFileSync(legacyPath, 256)?.trim();
        if (legacy) {
          parent.writeLeaf(legacy);
          return legacy;
        }
      }
    }

    const secret = randomBytes(32).toString('base64url');
    parent.writeLeaf(secret);
    return secret;
  }));
}

/**
 * Read the dispatch-report secret WITHOUT creating one.
 *
 * A caller that only needs to VERIFY an already-issued binding (for example
 * `botmux send` deciding whether this topic returns its results through
 * `botmux report`) must never mint signing authority as a side effect: a fresh
 * secret would silently invalidate every binding the daemon issued with the
 * real one, and an agent-side process has no business creating host
 * credentials. Returns undefined when absent or unreadable.
 */
export function readDispatchReportBindingSecret(dataDir: string): string | undefined {
  const coreOnly = isCoreOnlyProcess();
  try {
    const secret = readSecureHostFileSync(
      dispatchReportBindingSecretPath(dataDir, { coreOnly }),
      256,
    )?.trim();
    return secret || undefined;
  } catch {
    return undefined;
  }
}

function validDispatchRoot(value: string): boolean {
  return /^om_[A-Za-z0-9_-]{1,128}$/.test(value);
}

function validIdentity(value: string): boolean {
  return value.length > 0 && value.length <= 256 && !value.includes('\0');
}

function canonicalAttachment(raw: unknown): DispatchReportAttachment {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new Error('invalid dispatch report attachment');
  }
  const value = raw as Record<string, unknown>;
  const keys = ['sourceSessionId', 'sourceLarkAppId', 'ownerKey', 'sourceRouteRevision', 'revision', 'state', 'reportCapability'];
  if (Object.keys(value).length !== keys.length || Object.keys(value).some(key => !keys.includes(key))
    || typeof value.sourceSessionId !== 'string' || !validIdentity(value.sourceSessionId)
    || /[\x00-\x20\x7f]/u.test(value.sourceSessionId)
    || typeof value.sourceLarkAppId !== 'string' || !/^cli_[A-Za-z0-9_-]{1,128}$/u.test(value.sourceLarkAppId)
    || typeof value.ownerKey !== 'string' || !validIdentity(value.ownerKey)
    || /[\x00-\x20\x7f]/u.test(value.ownerKey)
    || typeof value.sourceRouteRevision !== 'number' || !Number.isSafeInteger(value.sourceRouteRevision) || value.sourceRouteRevision < 1
    || typeof value.revision !== 'number' || !Number.isSafeInteger(value.revision) || value.revision < 1
    || !['pending', 'active', 'moved', 'closed', 'unknown'].includes(value.state as string)
    || !['verified', 'manual', 'unavailable'].includes(value.reportCapability as string)) {
    throw new Error('invalid dispatch report attachment');
  }
  return {
    sourceSessionId: value.sourceSessionId,
    sourceLarkAppId: value.sourceLarkAppId,
    ownerKey: value.ownerKey,
    sourceRouteRevision: value.sourceRouteRevision,
    revision: value.revision,
    state: value.state as DispatchReportAttachment['state'],
    reportCapability: value.reportCapability as DispatchReportAttachment['reportCapability'],
  };
}

function canonicalPayload(input: {
  dispatchRoot: string;
  targetLarkAppId: string;
  targetSessionId: string;
  targetChatId?: string;
  targetScope?: 'thread' | 'chat';
  sourceName?: string;
  issuedAt?: string;
  reply?: DispatchReportBindingPayload['reply'];
  taskOwner?: DispatchReportBindingPayload['taskOwner'];
  attachment?: DispatchReportAttachment;
}): DispatchReportBindingPayload {
  const dispatchRoot = input.dispatchRoot.trim();
  const targetLarkAppId = input.targetLarkAppId.trim();
  const targetSessionId = input.targetSessionId.trim();
  const targetChatId = input.targetChatId?.trim();
  if (!validDispatchRoot(dispatchRoot)) throw new Error('invalid dispatch root');
  if (!validIdentity(targetLarkAppId) || !validIdentity(targetSessionId)) {
    throw new Error('invalid dispatch report target');
  }
  if (targetChatId !== undefined && !/^oc_[A-Za-z0-9_-]{1,128}$/.test(targetChatId)) {
    throw new Error('invalid dispatch report target chat');
  }
  if (input.targetScope !== undefined && input.targetScope !== 'thread' && input.targetScope !== 'chat') {
    throw new Error('invalid dispatch report target scope');
  }
  const sourceName = input.sourceName?.trim().slice(0, 200) || 'dispatched subtask';
  const issuedAt = input.issuedAt ?? new Date().toISOString();
  if (!Number.isFinite(Date.parse(issuedAt))) throw new Error('invalid dispatch report issue time');
  if (input.reply && (!validDispatchRoot(input.reply.rootMessageId)
    || !validDispatchRoot(input.reply.sourceTurnId) || !/^cli_[A-Za-z0-9_]+$/.test(input.reply.reporterLarkAppId)
    || !targetChatId || input.targetScope !== 'thread')) throw new Error('invalid dispatch reply target');
  const owner = input.taskOwner;
  if (owner !== undefined && (!owner || !/^ou_[A-Za-z0-9_-]{1,128}$/.test(owner.openId)
      || !/^cli_[A-Za-z0-9_-]{1,128}$/.test(owner.receivingAppId)
      || !/^oc_[A-Za-z0-9_-]{1,128}$/.test(owner.receivingChatId)
      || (owner.consentMessageId !== undefined && !validDispatchRoot(owner.consentMessageId))
      || !targetChatId || owner.receivingChatId === targetChatId || input.targetScope !== 'thread')) {
    throw new Error('invalid dispatch task owner');
  }
  return {
    domain: DOMAIN,
    dispatchRoot,
    targetLarkAppId,
    targetSessionId,
    ...(targetChatId ? { targetChatId } : {}),
    ...(input.targetScope ? { targetScope: input.targetScope } : {}),
    sourceName,
    issuedAt,
    ...(input.reply ? { reply: { rootMessageId: input.reply.rootMessageId,
      sourceTurnId: input.reply.sourceTurnId, reporterLarkAppId: input.reply.reporterLarkAppId } } : {}),
    ...(owner ? { taskOwner: { openId: owner.openId, receivingAppId: owner.receivingAppId, receivingChatId: owner.receivingChatId,
      ...(owner.consentMessageId ? { consentMessageId: owner.consentMessageId } : {}) } } : {}),
    ...(input.attachment !== undefined ? { attachment: canonicalAttachment(input.attachment) } : {}),
  };
}

function signPayload(secret: string, payload: DispatchReportBindingPayload): string {
  return createHmac('sha256', secret).update(JSON.stringify(payload)).digest('base64url');
}

export function createDispatchReportBinding(
  secret: string,
  input: Omit<DispatchReportBindingPayload, 'domain'>,
): SignedDispatchReportBinding {
  if (!secret) throw new Error('dispatch report binding secret is empty');
  const payload = canonicalPayload(input);
  return { payload, signature: signPayload(secret, payload) };
}

export function verifyDispatchReportBinding(
  secret: string,
  dispatchRoot: string,
  raw: unknown,
): DispatchReportBindingPayload | null {
  if (!secret || !raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const binding = raw as Record<string, unknown>;
  if (!binding.payload || typeof binding.payload !== 'object' || Array.isArray(binding.payload)
    || typeof binding.signature !== 'string') return null;
  const candidate = binding.payload as Record<string, unknown>;
  try {
    const payload = canonicalPayload({
      dispatchRoot: typeof candidate.dispatchRoot === 'string' ? candidate.dispatchRoot : '',
      targetLarkAppId: typeof candidate.targetLarkAppId === 'string'
        ? candidate.targetLarkAppId
        : '',
      targetSessionId: typeof candidate.targetSessionId === 'string'
        ? candidate.targetSessionId
        : '',
      targetChatId: typeof candidate.targetChatId === 'string'
        ? candidate.targetChatId
        : undefined,
      targetScope: candidate.targetScope === 'thread' || candidate.targetScope === 'chat'
        ? candidate.targetScope
        : undefined,
      sourceName: typeof candidate.sourceName === 'string' ? candidate.sourceName : '',
      issuedAt: typeof candidate.issuedAt === 'string' ? candidate.issuedAt : '',
      ...(candidate.reply !== undefined ? { reply: candidate.reply as DispatchReportBindingPayload['reply'] } : {}),
      ...(candidate.taskOwner !== undefined ? { taskOwner: candidate.taskOwner as DispatchReportBindingPayload['taskOwner'] } : {}),
      ...(candidate.attachment !== undefined
        ? { attachment: candidate.attachment as DispatchReportAttachment } : {}),
    });
    if (candidate.domain !== DOMAIN || payload.dispatchRoot !== dispatchRoot) return null;
    const expected = Buffer.from(signPayload(secret, payload), 'base64url');
    const provided = Buffer.from(binding.signature, 'base64url');
    if (provided.length !== expected.length || !timingSafeEqual(provided, expected)) return null;
    return payload;
  } catch {
    return null;
  }
}

export function resolveVerifiedDispatchReportTarget(input: {
  registry: Record<string, unknown>;
  dispatchRoot: string;
  secret: string;
}):
  | { ok: true; binding: DispatchReportBindingPayload }
  | { ok: false; error: 'dispatch_target_unavailable' | 'dispatch_binding_unproven' | 'dispatch_attachment_inactive' } {
  // Registry entries and bindings are host-persisted JSON. Require own
  // properties so a prototype chain key cannot supply a signed binding.
  const registry = input.registry as unknown;
  if (!registry || typeof registry !== 'object' || Array.isArray(registry)
    || !Object.hasOwn(registry, input.dispatchRoot)) {
    return { ok: false, error: 'dispatch_target_unavailable' };
  }
  const rawEntry = (registry as Record<string, unknown>)[input.dispatchRoot];
  if (!rawEntry || typeof rawEntry !== 'object' || Array.isArray(rawEntry)) {
    return { ok: false, error: 'dispatch_target_unavailable' };
  }
  // An existing entry with a missing or inherited binding is an unproven
  // binding, not a missing target: callers must not turn it into a 404
  // missing-target fallback.
  if (!Object.hasOwn(rawEntry, 'reportBinding')) {
    return { ok: false, error: 'dispatch_binding_unproven' };
  }
  const binding = verifyDispatchReportBinding(
    input.secret,
    input.dispatchRoot,
    (rawEntry as Record<string, unknown>).reportBinding,
  );
  if (!binding) return { ok: false, error: 'dispatch_binding_unproven' };
  if (binding.attachment && (binding.attachment.state !== 'active'
    || binding.attachment.reportCapability !== 'verified')) {
    return { ok: false, error: 'dispatch_attachment_inactive' };
  }
  return { ok: true, binding };
}

/** 校验派单根是否持有指向当前调用方的有效回报绑定（含同 app 同群的 chat-scope 会话续接） */
export function hasVerifiedDispatchReportBindingForCaller(input: {
  registry: Record<string, unknown>;
  secret: string;
  dispatchRoot: string;
  callerAppId: string;
  callerSessionId: string;
  callerChatId?: string;
  callerScope?: 'thread' | 'chat';
}): boolean {
  const resolved = resolveVerifiedDispatchReportTarget({
    registry: input.registry,
    dispatchRoot: input.dispatchRoot,
    secret: input.secret,
  });
  if (!resolved.ok) return false;
  const { binding } = resolved;
  if (binding.targetLarkAppId !== input.callerAppId) return false;
  if (binding.targetSessionId === input.callerSessionId) return true;
  return binding.targetScope === 'chat'
    && input.callerScope === 'chat'
    && !!binding.targetChatId
    && binding.targetChatId === input.callerChatId;
}

export interface DispatchReportContinuationParty {
  sessionId: string;
  larkAppId: string;
  chatId?: string;
  scope?: 'thread' | 'chat';
  status?: string;
  rootMessageId?: string;
}

export type DispatchReportContinuationDecision =
  | { ok: true; binding: DispatchReportBindingPayload; next: SignedDispatchReportBinding | null }
  | { ok: false; error: 'dispatch_target_unavailable' | 'dispatch_binding_unproven' | 'dispatch_attachment_inactive'
      | 'continuation_authority_unsupported' | 'continuation_scope_unsupported' | 'continuation_app_mismatch'
      | 'continuation_chat_mismatch' | 'continuation_thread_unproven' | 'original_session_not_closed'
      | 'continuation_ambiguous' };

/** Decide whether a thread-scoped binding whose signed source session closed may be
 * re-issued to the caller. Pure: returns the re-signed binding, writes nothing.
 *
 * The signed payload carries app, chat and scope but not the thread root, so the
 * thread is proven through the daemon's own session rows: the original session's
 * root must be the caller's root, the original must be closed, and no other live
 * session may share that thread. Bindings with their own authority model
 * (attachment, taskOwner, reply) and chat-scope bindings keep their existing paths. */
export function resolveDispatchReportContinuation(input: {
  registry: Record<string, unknown>;
  secret: string;
  dispatchRoot: string;
  caller: DispatchReportContinuationParty;
  sessions: readonly DispatchReportContinuationParty[];
}): DispatchReportContinuationDecision {
  const resolved = resolveVerifiedDispatchReportTarget({
    registry: input.registry,
    dispatchRoot: input.dispatchRoot,
    secret: input.secret,
  });
  if (!resolved.ok) return resolved;
  const { binding } = resolved;
  if (binding.attachment || binding.taskOwner || binding.reply) {
    return { ok: false, error: 'continuation_authority_unsupported' };
  }
  if (binding.targetScope !== 'thread' || input.caller.scope !== 'thread') {
    return { ok: false, error: 'continuation_scope_unsupported' };
  }
  if (binding.targetLarkAppId !== input.caller.larkAppId) {
    return { ok: false, error: 'continuation_app_mismatch' };
  }
  if (binding.targetSessionId === input.caller.sessionId) return { ok: true, binding, next: null };
  if (!binding.targetChatId || binding.targetChatId !== input.caller.chatId) {
    return { ok: false, error: 'continuation_chat_mismatch' };
  }
  const original = input.sessions.find(session => session.sessionId === binding.targetSessionId
    && session.larkAppId === binding.targetLarkAppId);
  if (original && original.status !== 'closed') return { ok: false, error: 'original_session_not_closed' };
  const threadRoot = original?.rootMessageId;
  if (!threadRoot || !validDispatchRoot(threadRoot) || threadRoot !== input.caller.rootMessageId) {
    return { ok: false, error: 'continuation_thread_unproven' };
  }
  const rivals = input.sessions.filter(session => session.sessionId !== binding.targetSessionId
    && session.sessionId !== input.caller.sessionId
    && session.larkAppId === binding.targetLarkAppId
    && session.chatId === binding.targetChatId
    // Legacy persisted thread rows omit scope and the restore path treats them
    // as 'thread'; a missing scope must count as a thread rival, not be ignored.
    && (session.scope ?? 'thread') === 'thread'
    && session.rootMessageId === threadRoot
    && session.status !== 'closed' && session.status !== 'dormant' && session.status !== undefined);
  if (rivals.length > 0) return { ok: false, error: 'continuation_ambiguous' };
  const { domain: _domain, ...payload } = binding;
  return { ok: true, binding, next: createDispatchReportBinding(input.secret,
    { ...payload, targetSessionId: input.caller.sessionId }) };
}

/**
 * 派发交回落点：`dispatchRoot` 的回报绑定属于**同 app 的另一会话**时，调用方不能代派
 * （代派会把结果写进别人的报告链）。此处只做归属判断，不改写绑定；实际注入由 daemon
 * 按同一绑定复核后投给持有绑定的会话。
 */
export function resolveDispatchHandoffTarget(input: {
  registry: Record<string, unknown>;
  secret: string;
  dispatchRoot: string;
  callerAppId: string;
  callerSessionId: string;
}):
  | { ok: true; target: { sessionId: string; larkAppId: string; chatId?: string; scope?: 'thread' | 'chat' } }
  | { ok: false; error: 'dispatch_handoff_unavailable' } {
  const resolved = resolveVerifiedDispatchReportTarget({
    registry: input.registry,
    dispatchRoot: input.dispatchRoot,
    secret: input.secret,
  });
  if (!resolved.ok) return { ok: false, error: 'dispatch_handoff_unavailable' };
  const { binding } = resolved;
  if (binding.targetLarkAppId !== input.callerAppId) return { ok: false, error: 'dispatch_handoff_unavailable' };
  if (binding.targetSessionId === input.callerSessionId) return { ok: false, error: 'dispatch_handoff_unavailable' };
  return {
    ok: true,
    target: {
      sessionId: binding.targetSessionId,
      larkAppId: binding.targetLarkAppId,
      ...(binding.targetChatId ? { chatId: binding.targetChatId } : {}),
      ...(binding.targetScope ? { scope: binding.targetScope } : {}),
    },
  };
}

/**
 * Whether `dispatchRoot` is a registered dispatch in `<dataDir>/orchestrate-dispatch.json`.
 *
 * - `registered`: a binding signed with the fleet secret exists.
 * - `unregistered`: the registry was read and has no entry for this root, or
 *   only an unverifiable one (a forged/foreign entry does not make it a dispatch).
 * - `unknown`: the registry exists but could not be read or parsed. Callers
 *   deciding whether to keep a report protocol treat this like `registered`
 *   so a real dispatch never loses its instructions.
 */
export function dispatchRootRegistration(input: {
  dataDir: string;
  dispatchRoot: string;
  secret: string;
}): 'registered' | 'unregistered' | 'unknown' {
  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(join(input.dataDir, 'orchestrate-dispatch.json'), 'utf8'));
  } catch (error) {
    return (error as NodeJS.ErrnoException)?.code === 'ENOENT' ? 'unregistered' : 'unknown';
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return 'unknown';
  return resolveVerifiedDispatchReportTarget({
    registry: parsed as Record<string, unknown>, dispatchRoot: input.dispatchRoot, secret: input.secret,
  }).ok ? 'registered' : 'unregistered';
}
