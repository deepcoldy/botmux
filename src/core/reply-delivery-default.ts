/**
 * 最终回复投递方式的类型与「未显式配置时的缺省值」——叶子模块，不依赖 bot-registry，
 * 飞书 daemon（经 core/reply-delivery.ts 转出）与企微网关共用同一份判定。
 */

export type ReplyDelivery = 'send' | 'transcript';

/**
 * 未显式配置时的缺省投递方式：除 doubao 外**一律 `send`**——模型照旧自己执行
 * `botmux send` 发送回复。doubao 是唯一例外（缺省 `transcript`），原因见函数体注释。
 *
 * 「自动转发最终回复」（`replyDelivery: "transcript"`）在其余 CLI 上默认关闭（opt-in）：
 * 它改的不只是投递路径，还会改写系统提示、去掉逐轮 `<botmux_reminder>`、并让 solo
 * 会话的信封去壳，且 `/adopt` 不再按内容识别这类会话。交给使用者在 Dashboard 或
 * bots.json 里按需显式打开；验证成熟后再评估是否改为默认。
 *
 * 只按 CLI 判，不看沙盒：doubao 在 scratch 沙盒下采集不到，这一层仍返回 `transcript`，
 * 由 `effectiveReplyDelivery` 在运行时按沙盒回落 `send`（缺省值回落不告警，只有显式
 * 配置的 transcript 回落才告警）。Dashboard 的「当前 CLI 默认」展示也取这里。
 */
export function defaultReplyDeliveryFor(cliId: string | undefined): ReplyDelivery {
  // Doubao 例外，缺省 transcript：它的工具命令由账号级常驻 `doubao --type=service`
  // 进程执行，所有 TUI 共用一个；该进程的环境变量与进程树来自**第一个**拉起它的
  // 终端，而不是当前收到消息的会话。模型自己跑 `botmux send` 时，provenance 会按
  // 那棵进程树解析出别的会话（甚至别的 bot），回复被投到错误的群/身份下。
  // 自动转发最终回复模式下 daemon 从本会话 assignment.md / trajectory.jsonl 收最终
  // 回复，系统提示也不再教 `botmux send`，绕开这条串号路径。显式写 `send` 仍可退回。
  if (cliId === 'doubao') return 'transcript';
  return 'send';
}
