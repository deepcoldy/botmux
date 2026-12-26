import type { DurableCoordinationStore } from './durable-coordination.js';
import { storedSessionAnchorId } from '../core/types.js';
import { durableDirectSessionControlEvent } from './durable-lark-session-control.js';
import { listDurableSessionPages } from './durable-session-list.js';
import {
  canonicalPrimarySession,
  parseDurablePrimarySessionRecord,
} from './durable-session-primary.js';

export interface DurableSessionControlRequest {
  larkAppId: string;
  sessionKey?: string;
  sessionId: string;
  action: 'close' | 'resume';
}

export type DurableSessionControlRequestResult =
  | { ok: true; outcome: 'closed' | 'active'; alreadyClosed?: boolean }
  | {
      ok: true;
      outcome: 'closed_with_residual';
      residual: { reason?: string; taskId?: string };
      alreadyClosed?: boolean;
    }
  /**
   * 关闭已排入持久 inbox，但在等待窗口内尚未提交（如远端销毁 + 快照耗时较长）。
   * 这不是失败：operation 已经入队，consumer 会继续执行；调用方应提示「关闭中」并轮询会话状态。
   * 只用于 close：resume 仍按原样在超时后返回 `durable_control_timeout`。
   */
  | { ok: true; outcome: 'closing'; pending: true; operationId: string }
  | { ok: false; error: string };

function resultObject(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? value as Record<string, unknown>
    : undefined;
}

function closeResidual(value: unknown): { reason?: string; taskId?: string } | undefined {
  const raw = resultObject(value);
  if (!raw) return undefined;
  const reason = typeof raw.reason === 'string' ? raw.reason : undefined;
  const taskId = typeof raw.taskId === 'string' ? raw.taskId : undefined;
  return reason || taskId ? { ...(reason ? { reason } : {}), ...(taskId ? { taskId } : {}) } : undefined;
}

/**
 * 排入一个已鉴权的非卡片生命周期动作，并等待结果进入 canonical Session 快照。
 * operation id 绑定读到的 revision：不确定 HTTP 请求的重试复用同一副作用，
 * 后续 resume/close 产生新 revision 后则会获得新的 id。
 */
export async function requestDurableSessionControl(input: {
  store: DurableCoordinationStore;
  request: DurableSessionControlRequest;
  timeoutMs?: number;
  pollIntervalMs?: number;
  now?: () => number;
  wait?: (ms: number) => Promise<void>;
}): Promise<DurableSessionControlRequestResult> {
  const now = input.now ?? Date.now;
  const wait = input.wait ?? (ms => new Promise<void>(resolve => setTimeout(resolve, ms)));
  const timeoutMs = input.timeoutMs ?? 45_000;
  const pollIntervalMs = input.pollIntervalMs ?? 100;
  let canonicalKey = input.request.sessionKey;
  let initial = canonicalKey
    ? await input.store.readSession(canonicalKey)
    : undefined;
  let explicitKeyIdentityChanged = false;
  // Residual shadow rows at an anchor key pre-date primary admission and count
  // as "no canonical primary Session" (matching #3028); malformed primary
  // envelopes still throw inside canonicalPrimarySession(). A visible anchor
  // can also belong to a legacy sibling while the exact sessionId lives in a
  // personal-substitute lane, so a primary identity mismatch must fall through
  // to the same bounded id lookup instead of rejecting the wrong key.
  if (initial) {
    const initialSession = canonicalPrimarySession(initial);
    if (!initialSession) {
      initial = undefined;
      canonicalKey = undefined;
    } else if (initialSession.sessionId !== input.request.sessionId
        || initialSession.larkAppId !== input.request.larkAppId) {
      explicitKeyIdentityChanged = true;
      initial = undefined;
      canonicalKey = undefined;
    }
  }
  if (!initial) {
    for await (const records of listDurableSessionPages(input.store, {
      limit: 256,
      larkAppId: input.request.larkAppId,
      sessionId: input.request.sessionId,
      omitHistory: true,
    })) {
      const match = records.find(candidate => {
        try {
          const parsed = canonicalPrimarySession(candidate);
          return parsed !== undefined
            && parsed.sessionId === input.request.sessionId
            && parsed.larkAppId === input.request.larkAppId;
        } catch {
          return false;
        }
      });
      if (!match) continue;
      canonicalKey = match.sessionKey;
      // A repeated close needs the last control result, which the listing may omit.
      initial = await input.store.readSession(canonicalKey);
      break;
    }
  }
  if (!initial || !canonicalPrimarySession(initial)) {
    return {
      ok: false,
      error: explicitKeyIdentityChanged ? 'durable_session_identity_changed' : 'durable_session_not_found',
    };
  }
  canonicalKey ??= initial.sessionKey;
  const canonical = parseDurablePrimarySessionRecord(initial);
  if (canonical.session.sessionId !== input.request.sessionId
      || canonical.session.larkAppId !== input.request.larkAppId) {
    return { ok: false, error: 'durable_session_identity_changed' };
  }
  const targetStatus = input.request.action === 'close' ? 'closed' : 'active';
  const alreadyAtTarget = (
    snapshot: ReturnType<typeof parseDurablePrimarySessionRecord>,
  ): DurableSessionControlRequestResult => {
    const residual = input.request.action === 'close'
      ? closeResidual(resultObject(snapshot.controls.at(-1)?.result)?.residual)
      : undefined;
    return input.request.action === 'close'
      ? residual
        ? { ok: true, outcome: 'closed_with_residual', residual, alreadyClosed: true }
        : { ok: true, outcome: 'closed', alreadyClosed: true }
      : { ok: true, outcome: 'active' };
  };
  if (canonical.session.status === targetStatus) return alreadyAtTarget(canonical);
  const operationId = [
    'trusted-host.session-control',
    input.request.larkAppId,
    input.request.sessionId,
    String(initial.revision),
    input.request.action,
  ].join(':');
  const event = durableDirectSessionControlEvent({
    source: 'trusted-host',
    larkAppId: input.request.larkAppId,
    operationId,
    action: input.request.action,
    sessionId: input.request.sessionId,
    rootId: storedSessionAnchorId(canonical.session),
    cardMessageId: canonical.session.streamCardId,
    now: now(),
  });
  const inserted = await input.store.enqueueInbox(event);
  if (inserted.kind === 'conflict') {
    return { ok: false, error: 'durable_control_conflict' };
  }
  const deadline = now() + timeoutMs;
  // 截止后再读一次快照：等待最后一个间隔里提交的结果不应被当成「仍在进行」。
  for (let finalCheck = now() >= deadline; ; finalCheck = now() >= deadline) {
    const currentRecord = await input.store.readSession(canonicalKey);
    if (!currentRecord || !canonicalPrimarySession(currentRecord)) {
      return { ok: false, error: 'durable_session_disappeared' };
    }
    const current = parseDurablePrimarySessionRecord(currentRecord);
    if (current.session.sessionId !== input.request.sessionId) {
      return { ok: false, error: 'durable_session_identity_changed' };
    }
    const committed = current.controls.find(item => item.operationId === operationId);
    if (committed) {
      const result = resultObject(committed.result);
      if (current.session.status === targetStatus) {
        const residual = input.request.action === 'close'
          ? closeResidual(result?.residual)
          : undefined;
        return input.request.action === 'close'
          ? residual
            ? {
                ok: true,
                outcome: 'closed_with_residual',
                residual,
                ...(result?.alreadyClosed === true ? { alreadyClosed: true } : {}),
              }
            : {
                ok: true,
                outcome: 'closed',
                ...(result?.alreadyClosed === true ? { alreadyClosed: true } : {}),
              }
          : { ok: true, outcome: 'active' };
      }
      return {
        ok: false,
        error: typeof result?.error === 'string'
          ? result.error
          : 'durable_control_not_applied',
      };
    }
    if (finalCheck) {
      // 另一条路径（卡片、`/close`）已先把会话关掉：本 operation 之后只会是幂等
      // no-op，按「已关闭」回答，不必让调用方再轮询。
      if (current.session.status === targetStatus) return alreadyAtTarget(current);
      break;
    }
    await wait(pollIntervalMs);
  }
  return input.request.action === 'close'
    ? { ok: true, outcome: 'closing', pending: true, operationId }
    : { ok: false, error: 'durable_control_timeout' };
}
