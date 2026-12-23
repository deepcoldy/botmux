import type { IdentityRefusalReason } from './current-execution.js';

/**
 * What a person (or their agent) reads when a managed tool refuses to run
 * because its per-turn identity could not be fetched. One stable first line
 * keeps the error code greppable; the next two name the failing step and the
 * one thing to do about it. Nothing here comes from the session or the daemon
 * beyond the reason enum: no paths, tokens or environment.
 *
 * Most of these are NOT authorization problems. Saying so explicitly is the
 * point: an undifferentiated refusal sent people through /login, enroll and
 * setup again while the cause was on the botmux side.
 */
const GUIDANCE: Record<IdentityRefusalReason, { cause: string; next: string }> = {
  invalid_request: {
    cause: 'daemon 拒收了取票请求（参数不完整）。',
    next: '发 /restart 重建会话后重试；仍失败请把这几行报错发给 Bot 管理员。',
  },
  peer_unresolved: {
    cause: 'daemon 无法从本机连接识别出发起命令的进程（/proc 不可读，或命令经由代理/隔离环境转发）。',
    next: '在会话 CLI 里直接运行该命令；仍失败请把这几行报错发给 Bot 管理员。不是授权问题，不用重新授权。',
  },
  peer_scan_timeout: {
    cause: 'daemon 暂时未能在时限内完成本机连接的唯一持有者检查，当前命令未执行。',
    next: '稍后重试同一命令；持续出现请把这几行报错发给 Bot 管理员。不是授权问题，不用重新授权。',
  },
  lineage_unproven: {
    cause: 'daemon 没能证明这条命令属于会话当前正在执行的轮次（常见于后台任务或上一轮遗留进程里调用、轮次已结束、CLI 正在重启）。',
    next: '在当前轮次里由 CLI 直接执行。可先运行 `botmux execution current --json`：它也失败，说明当前没有可证明的轮次，重发一条消息再试。不是授权问题，不用重新授权。',
  },
  identity_decision_missing: {
    cause: 'daemon 没有收到本会话 worker 上报的身份模式，按安全默认拒绝取票（本命令属于当前轮次，这一步已通过）。',
    next: '稍等几秒重试；仍失败发 /restart 重启会话 CLI。不是授权问题，不用重新授权、enroll 或 setup。',
  },
  identity_decision_conflict: {
    cause: 'worker 上报的身份模式与会话结构不符（例如会话运行中改过 Bot 配置），daemon 暂停下发身份。',
    next: '发 /restart 让会话按当前配置重建；仍失败请 Bot 管理员查看 daemon 日志里的 [trigger-user-auth]。',
  },
  identity_model_single: {
    cause: '会话当前按单快照身份模式运行，与本包装脚本使用的进程证明模式不一致。',
    next: '发 /restart 让包装脚本与会话模式重新对齐。不是授权问题，不用重新授权。',
  },
  as_not_speaker: {
    cause: 'BOTMUX_AS 指定的人不是本轮的发言人。',
    next: 'BOTMUX_AS 只能填本轮发言人的 open_id（见提示词里列出的发言人或 <sender> 标签）。',
  },
  as_unavailable: {
    cause: '该 bot 不允许替其他发言人执行命令（开关未开，或本轮是无人值守、后台任务等没有发言人的运行），命令未执行。',
    next: '不要指定 BOTMUX_AS，直接运行命令，将以发起本轮的人的身份执行。',
  },
  identity_material_unavailable: {
    cause: '已证明是当前轮次，但 daemon 没有这一轮的身份材料（尚未准备、已被回收，或 daemon 刚重启）。',
    next: '重发一条消息开启新轮次后重试；连续出现再发 /login status 查看授权状态。',
  },
  bytecloud_grant_unavailable: {
    cause: '本命令所需的平台凭据已过期，平台暂未返回有效的新凭据。',
    next: '稍后在同一轮重试。已有授权继续保留，无需反复登录。',
  },
  bytecloud_grant_denied: {
    cause: '平台拒绝为这台机器续发本命令所需的凭据。',
    next: '请管理员检查平台授权和机器绑定。',
  },
  lark_grant_unavailable: {
    cause: '本轮的飞书用户凭据已过期，平台暂未返回有效的新凭据。',
    next: '稍后在同一轮重试。',
  },
  lark_grant_denied: {
    cause: '平台拒绝为这台机器续发本轮发起人的飞书用户凭据。',
    next: '请管理员检查平台授权和机器绑定。',
  },
  bytecloud_region_authorization_required: {
    cause: '当前 ByteCloud 分区的凭据已过期，平台要求重新授权该分区。',
    next: '在平台凭据页检查该站点的授权，完成后稍等片刻再重试。',
  },
  codebase_grant_authorization_required: {
    cause: 'Codebase 凭据已过期，平台要求重新授权。',
    next: '在平台凭据页检查 ByteCloud 和 Codebase 授权，完成后稍等片刻再重试。',
  },
  invalid_invocation: {
    cause: '包装脚本的参数不完整（会话、应用、端口或工具名缺失）。',
    next: '发 /restart 重建包装脚本。',
  },
  daemon_unreachable: {
    cause: '连不上 daemon 的本机取票接口（daemon 正在重启，或会话所在环境到不了本机回环地址）。',
    next: '稍等几秒重试；daemon 重启完成后仍失败，发 /restart 重启会话。',
  },
  daemon_timeout: {
    cause: '取票请求超时（daemon 正在等待平台凭据，或负载过高）。',
    next: '稍后重试；持续超时请 Bot 管理员查看 daemon 日志里的 [trigger-user-auth]。',
  },
  response_mismatch: {
    cause: 'daemon 返回的身份与本会话或本工具不匹配，按安全默认拒绝。',
    next: '重试一次；持续出现请联系 Bot 管理员（可能有另一个 daemon 占用了端口）。',
  },
  unspecified: {
    cause: 'daemon 拒绝了取票但没有说明原因（daemon 可能是较旧的版本）。',
    next: '先运行 `botmux execution current --json`：它失败说明当前没有可证明的轮次，重发一条消息再试；它成功则发 /restart 重启会话。',
  },
};

export function identityRefusalLines(
  tool: string,
  code: string,
  reason: IdentityRefusalReason,
  options?: { authorizeUrl?: string },
): string[] {
  const guidance = GUIDANCE[reason] ?? GUIDANCE.unspecified;
  const authorizeUrl = (reason === 'bytecloud_region_authorization_required'
    || reason === 'codebase_grant_authorization_required')
    ? options?.authorizeUrl : undefined;
  const next = authorizeUrl
    // Function replacer: a URL path may contain `$&`/`$'` etc., which a string
    // replacement would interpret as substitution patterns.
    ? guidance.next.replace('平台凭据页', () => `平台凭据页（${authorizeUrl}）`)
    : guidance.next;
  return [
    `botmux: ${code} [reason=${reason}]`,
    `botmux: ${tool} 未执行：${guidance.cause}`,
    `botmux: 下一步：${next}`,
  ];
}
