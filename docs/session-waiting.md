# 查看任务等待原因

飞书流式卡片、Dashboard 会话表格与看板，以及 `botmux observe` 共用当前会话的等待投影。
隐藏终端输出时，等待原因和下一步提示仍然可见。

| 原因 | 用户看到的含义 | 依据 |
| --- | --- | --- |
| `host_memory` | 等待主机资源 | 当前请求的 worker 内存准入拒绝 |
| `activation` | 等待激活 | 会话处于待办池，尚未启动 |
| `previous_turn` | 等待上一轮结束 | 当前卡片绑定的请求仍在等待自己的执行轮次 |
| `cli_start` | 等待 CLI 启动 | 活 worker 的原生输入尚未就绪，运行状态为启动中 |
| `workspace` | 等待工作区准备 | 工作区创建或提交选择仍在进行 |
| `repository` | 等待选择工作目录 | 选仓流程尚未完成 |
| `model_capacity` | 等待模型容量 | 当前轮次的原生容量队列信号 |
| `model_limit` | 等待模型额度恢复 | 当前 CLI 的限流状态，尚未到可重试时间 |
| `tool` | 等待工具执行完成 | 当前轮次、当前 worker 的工具启动事件 |
| `user_input` | 等待你的选择 | 原生交互卡片仍有效 |

卡片提供对应提示；停止、打开终端、选仓和交互选择沿用现有入口。
TRAE 模型容量排队的卡片展示仍受 `dashboard.modelQueueNotify` 开关控制；状态接口保留可验证的容量等待事实。
没有可靠信号的执行阶段维持未知，不根据缺少输出、耗时或旧屏幕推断模型思考或任务失败。

## 时间和失效

`waiting` 包含 `reason`、`sinceMs`、`observedAtMs` 和 `elapsedSeconds`。
`sinceMs` 是本轮首次观察到当前原因的时间，界面显示“已等待至少 N 秒”，不把整轮运行时间当作当前等待时间。
新轮次、worker generation 或派发尝试变化会重新计时。原因变化、执行恢复和会话关闭会撤销旧等待。
这些记录仅用于展示，不写入持久 Session，不改变调度、权限、重试或恢复行为。重启后没有旧时间证据时重新观察。

`botmux observe --session <id>` 的 `waiting` 字段只有在 daemon 返回已知实时状态时才出现。
关闭、查询失败和无可靠等待原因时不返回旧值。Dashboard 的增量推送使用 `waiting: null` 清除此前的等待提示。

## 验证

行为用例覆盖原因切换、准确轮次与 generation、内存拒绝后恢复、交互等待、缺失证据、计时和失败查询。
浏览器用例加载实际 Dashboard React 页面，使用模拟 SessionRow 验证可见等待内容；截图不包含真实会话或用户数据。
