import { legacyTMatesResidualClause } from '../core/legacy-tmates.js';
import type { ClosedSessionNonResumableError } from '../core/session-resume-eligibility.js';

/** Concise explanation for a closed session that the daemon will always refuse to resume. */
export function closedSessionNonResumableSummary(error: ClosedSessionNonResumableError): string {
  switch (error) {
    case 'adopt_unsupported':
      return 'adopt 接管会话不支持恢复';
    case 'workspace_retired':
      return '工作区已回收，无法恢复';
    case 'deferred_unmaterialized':
      return '静默定时轮次未发布话题，仅保留审计记录，无法恢复';
    case 'legacy_tmates_retirement':
      return '旧版 TMates 集成已移除，无法恢复';
  }
}

/** Compact label for narrow table columns (e.g. `target` in `botmux list --closed`). */
export function closedSessionNonResumableShortTag(error: ClosedSessionNonResumableError): string {
  switch (error) {
    case 'adopt_unsupported':
      return 'adopt 接管';
    case 'workspace_retired':
      return '工作区已回收';
    case 'deferred_unmaterialized':
      return '静默定时记录';
    case 'legacy_tmates_retirement':
      return 'TMates 已移除';
  }
}

/** Render a failed `botmux resume` daemon response without importing the CLI entrypoint. */
export function resumeFailureMessage(errCode: unknown, body?: { activeSessionId?: unknown }): string {
  if (errCode === 'anchor_occupied') {
    const occ = typeof body?.activeSessionId === 'string'
      ? ` (占用者: ${body.activeSessionId.substring(0, 12)})` : '';
    return `❌ 当前话题已有新的活跃会话${occ}，无法 resume 旧会话。`;
  }
  if (errCode === 'not_closed') return '❌ 会话当前不是 closed 状态，无需 resume。';
  if (errCode === 'not_found') return '❌ daemon 中找不到该会话（可能已被清理）。';
  if (errCode === 'adopt_unsupported') return '❌ adopt 接管会话不支持 resume。';
  if (errCode === 'deferred_unmaterialized') return '❌ 该静默定时轮次未创建话题，隐藏会话只保留审计记录，不能 resume。';
  if (errCode === 'resume_cancelled') return '❌ 恢复过程中会话被关闭，本次 resume 已取消。';
  if (errCode === 'workspace_retired') return '❌ 该会话的工作区已回收，无法恢复。请在有效工作区创建新会话。';
  if (errCode === 'legacy_tmates_retirement') return `❌ ${legacyTMatesResidualClause()}`;
  if (errCode === 'codex_unarchive_failed') return '❌ Codex 解除归档失败，会话保持 closed；请稍后重试恢复。';
  if (errCode === 'resume_start_failed') return '❌ 远程后端恢复进程未能启动，会话已恢复为 closed；请稍后重试。';
  if (errCode === 'resume_reconciliation_required') return '❌ 远程恢复启动失败，且无法证明已回到 closed；会话保持保护状态，请先重试关闭或检查远端状态。';
  return `❌ 恢复失败: ${String(errCode)}`;
}
