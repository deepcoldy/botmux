/**
 * Pure state, backoff, error-classification and navigation helpers for Feishu
 * bot onboarding polling and dialog exit/backtracking rules.
 *
 * Kept DOM- and React-free so unit tests can exercise every transition directly
 * and mutation tests can verify each invariant cleanly.
 */

export type FeishuOnboardingStatus =
  | 'starting'
  | 'waiting_for_scan'
  | 'verifying'
  | 'configuring_permissions'
  | 'waiting_for_platform_scan'
  | 'needs_owner'
  | 'needs_hosted_enrollment'
  | 'completed'
  | 'failed'
  | 'cancelled';

export interface FeishuOnboardingJobLike {
  id: string;
  status: FeishuOnboardingStatus;
  appId?: string;
  registrationMode?: 'web' | 'compat' | 'local' | 'manual';
  error?: string;
  message?: string;
}

/** Normal steady-state polling cadence while an onboarding job is active. */
export const FEISHU_POLL_INTERVAL_MS = 1_200;

/** Bounded exponential backoff for transient poll failures: 1.5s -> 3s -> 6s -> 10s. */
export const FEISHU_POLL_RETRY_BASE_MS = 1_500;
export const FEISHU_POLL_RETRY_MAX_MS = 10_000;

export function feishuPollRetryDelayMs(consecutiveFailures: number): number {
  const exponent = Math.max(0, Math.floor(consecutiveFailures) - 1);
  return Math.min(FEISHU_POLL_RETRY_MAX_MS, FEISHU_POLL_RETRY_BASE_MS * 2 ** exponent);
}

/**
 * Stop polling only when the server reports a terminal state (`completed`,
 * `failed`, `cancelled`) or pauses for manual owner input (`needs_owner`).
 * `needs_hosted_enrollment` keeps polling so the dialog updates once the
 * external platform handoff completes.
 */
export function shouldStopFeishuPolling(job: Pick<FeishuOnboardingJobLike, 'status'>): boolean {
  return job.status === 'completed'
    || job.status === 'failed'
    || job.status === 'cancelled'
    || job.status === 'needs_owner';
}

/**
 * Whether leaving the dialog must call `POST /api/bot-onboarding/:id/cancel`
 * to abort in-flight work or discard the server-side pending draft.
 *
 * Note: `needs_owner` stops polling, yet still holds an uncommitted pending
 * draft on disk, so exiting `needs_owner` MUST invoke server-side cancel.
 * `needs_hosted_enrollment` intentionally keeps its private draft on close so
 * the user can finish platform enrollment and come back.
 */
export function needsServerCancelOnExit(job: Pick<FeishuOnboardingJobLike, 'id' | 'status'>): boolean {
  if (!job.id) return false;
  return job.status !== 'completed'
    && job.status !== 'failed'
    && job.status !== 'cancelled'
    && job.status !== 'needs_hosted_enrollment';
}

/**
 * Whether Escape / backdrop dismissal is permitted in the Feishu dialog.
 * Allows safe exit from `needs_owner` (via confirmation + draft cleanup)
 * instead of trapping the user inside a modal with no way out.
 */
export function canCloseFeishuOnboardingDialog(args: {
  cancelling: boolean;
  viewKind: 'form' | 'job' | 'wecom-job';
  jobStatus?: FeishuOnboardingStatus;
}): boolean {
  if (args.cancelling) return false;
  if (args.viewKind !== 'job') return true;
  return args.jobStatus === 'completed'
    || args.jobStatus === 'failed'
    || args.jobStatus === 'cancelled'
    || args.jobStatus === 'waiting_for_scan'
    || args.jobStatus === 'needs_hosted_enrollment'
    || args.jobStatus === 'needs_owner';
}

/** Exiting `needs_owner` requires explicit confirmation because an app may already exist. */
export function requiresCancelConfirmation(job: Pick<FeishuOnboardingJobLike, 'status'>): boolean {
  return job.status === 'needs_owner';
}

/**
 * Offer a non-destructive "Back to edit" button that preserves form inputs in
 * `waiting_for_scan` and in `failed` views where no `appId` has been created
 * yet (excluding `manual`, which already renders its own dedicated back button).
 */
export function canBackToOnboardingForm(
  job: Pick<FeishuOnboardingJobLike, 'status' | 'appId' | 'registrationMode'>,
): boolean {
  if (job.status === 'waiting_for_scan') return true;
  if (job.status === 'failed' && !job.appId?.trim() && job.registrationMode !== 'manual') return true;
  return false;
}

export type FeishuPollOutcome<TJob extends FeishuOnboardingJobLike> =
  | { kind: 'updated'; job: TJob; terminal: boolean; nextDelayMs: number | null }
  | { kind: 'not_found'; job: TJob; error: string }
  | { kind: 'transient_error'; error: string; retryCount: number; nextDelayMs: number };

export function resolveFeishuPollHttpResponse<TJob extends FeishuOnboardingJobLike>(input: {
  status: number;
  ok: boolean;
  body: unknown;
  previousJob: TJob;
  consecutiveFailures: number;
}): FeishuPollOutcome<TJob> {
  const bodyObj = input.body && typeof input.body === 'object'
    ? input.body as Record<string, unknown>
    : null;
  const errorCode = typeof bodyObj?.error === 'string' && bodyObj.error.trim()
    ? bodyObj.error.trim()
    : `http_${input.status}`;
  const errorText = typeof bodyObj?.message === 'string' && bodyObj.message.trim()
    ? bodyObj.message.trim()
    : errorCode;

  if (input.status === 404) {
    return {
      kind: 'not_found',
      error: errorText,
      job: {
        ...input.previousJob,
        status: 'failed',
        error: errorCode,
        message: errorText,
      },
    };
  }

  if (input.ok && bodyObj?.job && typeof bodyObj.job === 'object') {
    const nextJob = bodyObj.job as TJob;
    const terminal = shouldStopFeishuPolling(nextJob);
    return {
      kind: 'updated',
      job: nextJob,
      terminal,
      nextDelayMs: terminal ? null : FEISHU_POLL_INTERVAL_MS,
    };
  }

  const retryCount = Math.max(0, Math.floor(input.consecutiveFailures)) + 1;
  return {
    kind: 'transient_error',
    error: errorText,
    retryCount,
    nextDelayMs: feishuPollRetryDelayMs(retryCount),
  };
}

export function resolveFeishuPollNetworkError(
  error: unknown,
  consecutiveFailures: number,
): Extract<FeishuPollOutcome<FeishuOnboardingJobLike>, { kind: 'transient_error' }> {
  const raw = error instanceof Error ? error.message : String(error);
  const message = raw.trim() || 'network_error';
  const retryCount = Math.max(0, Math.floor(consecutiveFailures)) + 1;
  return {
    kind: 'transient_error',
    error: message,
    retryCount,
    nextDelayMs: feishuPollRetryDelayMs(retryCount),
  };
}

export interface OnboardingPollCopy {
  retryCheckLabel: string;
  retryingLabel: string;
  backToEditLabel: string;
  statusCancelled: string;
  cancelNeedsOwnerConfirmTitle: string;
  cancelNeedsOwnerConfirmButton: string;
  cancelNeedsOwnerKeepButton: string;
  pollTransientHint(retryCount: number, error: string, hasAppId: boolean): string;
  cancelNeedsOwnerConfirmMessage(appId?: string): string;
}

export function onboardingPollCopy(locale: 'zh' | 'en'): OnboardingPollCopy {
  if (locale === 'en') {
    return {
      retryCheckLabel: 'Retry check',
      retryingLabel: 'Checking…',
      backToEditLabel: 'Back to edit',
      statusCancelled: 'Onboarding cancelled',
      cancelNeedsOwnerConfirmTitle: 'Cancel bot onboarding?',
      cancelNeedsOwnerConfirmButton: 'Discard draft & exit',
      cancelNeedsOwnerKeepButton: 'Keep editing',
      pollTransientHint: (retryCount, error, hasAppId) => (
        hasAppId
          ? `Status check temporarily failed (auto-retry #${retryCount}): ${error}. Existing App ID and progress are preserved; do not recreate the app.`
          : `Status check temporarily failed (auto-retry #${retryCount}): ${error}. Progress is preserved; retrying automatically.`
      ),
      cancelNeedsOwnerConfirmMessage: appId => (
        appId
          ? `Cancel this onboarding and discard the local draft? The Feishu app (${appId}) has already been created and will stay in Feishu Open Platform, but will not be added to botmux.`
          : 'Cancel this onboarding and discard the local draft? Nothing will be added to botmux.'
      ),
    };
  }
  return {
    retryCheckLabel: '立即重查',
    retryingLabel: '重查中…',
    backToEditLabel: '返回修改',
    statusCancelled: '已取消本次添加',
    cancelNeedsOwnerConfirmTitle: '取消添加机器人？',
    cancelNeedsOwnerConfirmButton: '放弃草稿并退出',
    cancelNeedsOwnerKeepButton: '继续填写管理员',
    pollTransientHint: (retryCount, error, hasAppId) => (
      hasAppId
        ? `状态查询暂时失败（第 ${retryCount} 次自动重试中）：${error}。已获取的 App ID 与进度已保留，请勿重复创建。`
        : `状态查询暂时失败（第 ${retryCount} 次自动重试中）：${error}。当前进度已保留，正在自动重试。`
    ),
    cancelNeedsOwnerConfirmMessage: appId => (
      appId
        ? `确认取消本次添加并清理本地草稿吗？飞书应用（${appId}）已创建，仍保留在飞书开放平台，不会写入 botmux 配置。`
        : '确认取消本次添加并清理本地草稿吗？取消后不会写入 botmux 配置。'
    ),
  };
}
