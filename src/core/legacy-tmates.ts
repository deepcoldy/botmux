/**
 * Narrow compatibility for the REMOVED TMates Managed Agent integration
 * (PR #5995 / issue #5993).
 *
 * This module deliberately contains NO TMates protocol/client code. It only
 * recognizes the durable signatures left by older versions so those rows can be
 * retired safely:
 *   - persisted remote-runner state with `provider: 'tmates'`;
 *   - the frozen legacy launcher prefix `botmux tmates-runner`.
 *
 * The recognition is keyed on the SESSION row (its frozen snapshot / persisted
 * state), never on the live bots.json config: after a user migrates a Bot to
 * another adapter, its NEW sessions must not be classified as legacy TMates.
 */

export const LEGACY_TMATES_PROVIDER = 'tmates';

/** Exact `wrapperCli` value the old TMates option wrote. */
export const LEGACY_TMATES_WRAPPER = 'botmux tmates-runner';

/**
 * `CloseResidual.reason` for a legacy TMates row that was closed locally but
 * whose remote task this version can no longer cancel. Treated as a REMOTE
 * residual (the cloud task may still be running), never as a local-subtree one.
 */
export const LEGACY_TMATES_RESIDUAL_REASON = 'legacy_tmates_integration_removed';

export function isLegacyTMatesWrapper(wrapperCli?: string | null): boolean {
  return typeof wrapperCli === 'string' && wrapperCli.trim() === LEGACY_TMATES_WRAPPER;
}

export interface LegacyTMatesSessionLike {
  remoteBackendState?: {
    provider?: string | null;
    remoteSessionId?: string | null;
    /** The real TMates run id (numeric); `remoteSessionId` is only a local runner UUID. */
    agentThreadId?: string | null;
    providerState?: { runId?: unknown; receipts?: unknown } | null;
  } | null;
  cliLaunchSnapshot?: { wrapperCli?: string | null } | null;
  wrapperCli?: string | null;
  agentFrozen?: boolean;
  legacyTMatesResidual?: {
    remoteTaskIds?: string[];
    retiredAt: string;
  };
  legacyTMatesRetirementNotice?: {
    remoteTaskIds?: string[];
    /** R2 single-id shape, accepted only for migration/replay. */
    remoteTaskId?: string;
    noticePending: true;
    retiredAt: string;
  };
}

/**
 * True only for a session that was actually a TMates remote session. A
 * persisted provider value is authoritative in BOTH directions: any present
 * non-TMates provider (including an explicitly null corrupt value) forbids the
 * wrapper fallback. Only a row with no provider metadata uses the frozen launch
 * snapshot / row wrapper. When `cliLaunchSnapshot` exists, its `wrapperCli:null`
 * means "explicitly no wrapper" and must NOT fall through to the row's stale
 * `wrapperCli` (mirrors the old `sessionWrapperCli` contract).
 */
export function sessionIsLegacyTMates(session: LegacyTMatesSessionLike | null | undefined): boolean {
  if (!session) return false;
  const provider = session.remoteBackendState?.provider;
  if (provider !== undefined) return provider === LEGACY_TMATES_PROVIDER;
  if (session.cliLaunchSnapshot) {
    return isLegacyTMatesWrapper(session.cliLaunchSnapshot.wrapperCli);
  }
  return isLegacyTMatesWrapper(session.wrapperCli);
}

function validRunId(value: unknown): value is string {
  return typeof value === 'string' && /^[1-9]\d{0,31}$/.test(value.trim());
}

/** All real run ids left by the old provider, including rebuild receipts. */
export function legacyTMatesRemoteTaskIds(
  session: LegacyTMatesSessionLike | null | undefined,
): string[] {
  const state = session?.remoteBackendState;
  const providerState = state?.providerState;
  const candidates: unknown[] = [state?.agentThreadId, providerState?.runId];
  if (Array.isArray(providerState?.receipts)) {
    for (const receipt of providerState.receipts) {
      if (receipt && typeof receipt === 'object' && !Array.isArray(receipt)) {
        candidates.push((receipt as { runId?: unknown }).runId);
      }
    }
  }
  const ids: string[] = [];
  for (const candidate of candidates) {
    if (!validRunId(candidate)) continue;
    const id = candidate.trim();
    if (!ids.includes(id)) ids.push(id);
  }
  return ids;
}

/** The single run id, or undefined when zero/multiple ids prevent a unique name. */
export function legacyTMatesRemoteTaskId(
  session: LegacyTMatesSessionLike | null | undefined,
): string | undefined {
  const ids = legacyTMatesRemoteTaskIds(session);
  return ids.length === 1 ? ids[0] : undefined;
}

/** A display label that never discards additional runs left by a rebuild. */
export function legacyTMatesRemoteTaskLabel(
  session: LegacyTMatesSessionLike | null | undefined,
): string | undefined {
  const ids = legacyTMatesRemoteTaskIds(session);
  return ids.length ? ids.join(', ') : undefined;
}

/** Rebuild the permanent residual even after its notification was acknowledged. */
export function legacyTMatesResidualForRow(
  row: Pick<LegacyTMatesSessionLike, 'legacyTMatesResidual' | 'legacyTMatesRetirementNotice'> | null | undefined,
): { reason: typeof LEGACY_TMATES_RESIDUAL_REASON; taskId?: string } | undefined {
  const residual = row?.legacyTMatesResidual;
  const pending = row?.legacyTMatesRetirementNotice;
  if (!residual && !pending) return undefined;
  const remoteTaskIds = (residual?.remoteTaskIds ?? pending?.remoteTaskIds ?? [])
    .concat(residual || !pending?.remoteTaskId ? [] : [pending.remoteTaskId])
    .map(id => typeof id === 'string' ? id.trim() : '')
    .filter((id, index, ids) => !!id && ids.indexOf(id) === index);
  return {
    reason: LEGACY_TMATES_RESIDUAL_REASON,
    ...(remoteTaskIds.length ? { taskId: remoteTaskIds.join(', ') } : {}),
  };
}

/**
 * Whether a closed row must stay closed and continuity must create a fresh
 * session. This covers both newly parked permanent residuals and older rows:
 * R2 pending-only markers replay as a residual, while pre-outbox TMates rows
 * are recognized by their authoritative provider / frozen wrapper metadata.
 */
export function sessionHasLegacyTMatesRetirement(
  session: LegacyTMatesSessionLike | null | undefined,
): boolean {
  return legacyTMatesResidualForRow(session) !== undefined || sessionIsLegacyTMates(session);
}

/** IDs represented by a CloseResidual task label (numeric ids never contain commas). */
export function legacyTMatesResidualTaskIds(residual?: { taskId?: string }): string[] {
  return (residual?.taskId ?? '').split(',').map(id => id.trim())
    .filter((id, index, ids) => !!id && ids.indexOf(id) === index);
}

/**
 * The user-facing residual clause for an explicit `/close`. It must keep the
 * two facts separate: the local row is closed; the remote TMates task is NOT
 * cancelled by this version and may still be running.
 */
export function legacyTMatesResidualClause(taskId?: string): string {
  const target = taskId ? `（远端任务 ${taskId}）` : '';
  return `TMates Managed Agent 集成已在当前版本移除，本版本无法取消或停止该远端任务${target}；`
    + '若它仍在运行，请到 TMates 平台手动停止。本地会话已关闭、聊天记录保留，'
    + '并请在 Bot 设置中把该 Bot 切换到其他 CLI 适配器。';
}

/**
 * Availability diagnostic for a bot row still carrying the legacy wrapper.
 * Distinguishes "the launcher binary exists" from "the removed subcommand no
 * longer works", so the Dashboard/setup does not report a false available.
 */
export function legacyTMatesUnavailableReason(): string {
  return 'TMates Managed Agent 集成已移除：`botmux tmates-runner` 入口不再可用。'
    + '请在 Bot 设置中把 CLI 切换为其他适配器，并清空 wrapperCli 里的 `botmux tmates-runner`';
}

/**
 * Startup notice emitted when restore auto-retires an active legacy TMates row.
 * Delivered by the daemon after the IM dispatcher is up (same boundary as the
 * other startup notices).
 */
export interface LegacyTMatesRetirementStartupNotice {
  kind: 'legacy_tmates_retirement';
  sessionId: string;
  larkAppId?: string;
  chatId?: string;
  rootMessageId?: string;
  ownerOpenId?: string;
  remoteTaskIds?: string[];
}

/**
 * The proactive notice delivered after a daemon startup auto-retires a legacy
 * row. Distinct framing from an explicit close but the same safety facts.
 */
export function legacyTMatesStartupNoticeText(remoteTaskIds?: readonly string[] | string): string {
  const taskLabel = typeof remoteTaskIds === 'string'
    ? remoteTaskIds.trim()
    : (remoteTaskIds ?? []).map(id => id.trim()).filter(Boolean).join(', ');
  return '启动恢复：检测到一个旧的 TMates Managed Agent 会话。该集成已在当前版本移除，'
    + '我已把这个本地话题会话关闭并保留聊天记录，但本版本无法停止远端 TMates 任务'
    + (taskLabel ? `（任务 ${taskLabel}）` : '')
    + '；若任务仍在运行，请前往 TMates 平台手动停止。请在 Bot 设置中把此 Bot 切换到其他 CLI 适配器后再使用。';
}
