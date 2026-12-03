# 钉钉 CLI 接入（第二阶段）

本阶段接入本机命令、身份配对、私有配置、专用 core 与 fleet；Dashboard 页面由后续变更提供。离线测试不等于真实钉钉租户、权限及消息收发已经验收。

下图从隔离 HOME 的真实 TTY 菜单输出回放渲染，未输入任何凭据或创建平台应用：

![钉钉接入入口](screenshots/dingtalk-setup-source.png)

## 准备与首次接入

1. 在钉钉开发者后台创建**企业内部应用**，启用机器人与 Stream 接收模式，发布版本；准备主动单聊/群聊发送权限（用于回复地址过期后的发送）。无组织的个人账号需先解决组织与开发权限。
2. 本机准备已登录的 AI CLI、项目目录，以及一个未占用的 core 端口。
3. 在宿主交互终端运行 `botmux setup`，在来源菜单末尾选择钉钉。输入 Client ID、隐藏输入的 Client Secret、CLI/模型、目录、后端与端口。建议端口跳过已登记的钉钉 core；显式冲突会被拒绝，配对后提交前再次检查。此检查不预留端口，其它程序的真实占用仍由启动检查拒绝。
4. 本机确认后，等待 Stream 首连成功；用预期管理员账号**单聊机器人发送完整随机挑战码**。群聊、媒体、过期挑战不授予权限。
5. 配对完成后私有配置独立保存至 `~/.botmux/dingtalk/connections/<clientId哈希>/config.json`；Secret 只在同目录的不可变代文件中，目录/文件为 0700/0600，不写飞书的 `bots.json` 或 `.env`。已存在配置不会被首次接入覆盖。

配置保存**不会自动启动整个 fleet**，也不表示已上线。以向导返回的配置路径为准：

```bash
# 前台验证，只启动自己的网关和专用 core；Ctrl-C 正常停止
botmux dingtalk --config /absolute/registered/config.json

# fleet 已运行时，只控制指定连接
botmux dingtalk start --config /absolute/registered/config.json
botmux dingtalk stop --config /absolute/registered/config.json
botmux dingtalk restart --config /absolute/registered/config.json
botmux dingtalk status --json
botmux dingtalk logs --config /absolute/registered/config.json --lines 100
# 专用 core 的 stdout 和 stderr
botmux dingtalk logs --config /absolute/registered/config.json --core --lines 100
```

后台模式需要包含本功能的新版本 supervisor。fleet 未运行时 `start` 只保存运行意图，并提示在宿主执行普通 `botmux start`；不偷偷重启其它机器人。对新接入做隔离验证可先用前台方式。进程 `started` 与钉钉认证后的 `connected` 是不同状态。

`logs` 默认读取 fleet 日志目录中该网关的 out/err，`--core` 读取私有连接目录中的 core out/err；配置或期望状态损坏时仍可查日志。尚未生成日志会明确提示，不视作参数错误；前台网关日志在启动终端。命令只接受当前数据根的登记路径。

`status` 是只读操作，沙盒中也可查看可读的登记数据；宿主 PID 不可观测时显示 `unknown`，不能据此判断离线或重启。沙盒提示写 stderr，不混入 `--json` 输出。参数错误退出 2，操作失败退出 1；向导主动取消正常退出，不提交配置。

同一 Client ID 只能运行一个网关。`identify` 与正式网关使用同一把本机锁，冲突时拒绝，不强杀已有进程。钉钉会随机分流同应用的多个连接，本机锁不提供跨主机/不同 HOME 或不同数据根的一致性。

宿主的挂载点、HOME 和数据根之上的目录由操作者信任管理，可以使用系统挂载账号和 HOME 软链，不要求它们全部由 root 或当前用户持有。严格的属主/0700/禁软链约束从钉钉数据根开始，覆盖其内部目录；配置/密钥文件仍须为当前用户私有的 0600 文件。不会为兼容性修改既有宿主目录权限，也不防御有权替换宿主挂载点的管理员。配置身份按规范化父路径计算；同一 HOME 的别名和真实路径共用一个 configId、fleet 成员及运行状态，根本身和内部软链不能借规范化绕过检查。

## 验证另一个账号

先停正式网关，再在宿主执行：

```bash
botmux dingtalk identify --config /absolute/registered/config.json --output /absolute/new-identity.json
```

新文件以独占创建、0600 与 fsync 保存，不能覆盖旧文件或软链；终端只显示文件位置，不显示 staffId。验证不自动修改权限。管理员在本机核对同企业账号后，才显式授权。不要把 Secret、挑战码或身份文件发到公开群里。

输出父目录在连接 Stream 前规范化并打开固定描述符，因此 `/tmp`、HOME 等父目录别名可用；缺失父目录会提前创建。配对等待期间原别名变动不会改投另一个目录，父目录本体被替换则拒绝提交。取消不留下半写入身份文件，但预创建的空目录可能保留。

## 聊天命令与权限

- `/help`、`/status`、`/stop`、`/restart`：帮助、状态、精确停止、重开会话。
- `/grant <staffId>`、`/revoke <staffId>`：仅当前配置管理员可用；禁通配符，首期禁止通过聊天撤销任何管理员。先持久记录管理意图，再由 tick 持锁 CAS 更新，不在 Stream 回调里等待锁。
- `/repo` 列出允许根内的目录；`/repo <相对目录>` 为当前路由选目录。只能在空闲时切换，共享群会话仅管理员可切；realpath 必须仍在允许根内，新会话再次校验，拒绝软链逃逸。

单聊连续对话；群聊默认按人隔离，只有平台真正 @ 机器人的事件才接纳。群内回复仍是公开消息，按人隔离不是群内隐私或操作系统沙箱。

未知的管理写入结果不会自动重放（包括写盘后崩溃与 ABA）；先在本机核查 ACL，再显式发起新操作。撤权先解绑旧路由并持久补停，不能靠重新授权复活旧任务。

## 运行边界

- 网关与 CLI 的身份、环境及状态分离；`DINGTALK_*`、`WECOM_*`、继承的 BotMux/飞书会话标记不进入专用 core 的普通环境。
- core 只监听 loopback；验证自己启动的 PID、bot ID 和 boot 后才订阅 Stream。恢复旧 core 必须验证进程出生身份与归属，不按 PID 猜测强杀。
- 停机先停止调度、排空已收到的 callback 与在途 tick，再停 core。20 秒排空预算耗尽时通过真实 I/O AbortSignal 结算在途请求，不只放弃等待。配置/凭据/状态等永久错误退出 78，当前 fleet 不自动重启；排空时后到的普通异常或 core 退出不得把 78 降为 1，普通失败遇到永久错误可升级到 78。显式启动仍可重试。
- 运行期间 ACL 与群路由策略可读取新配置；身份、凭据来源和托管 core 设置变化需要重启，不静默把旧任务送入新执行器。
- 图片/文件、互动卡片、结构化提问按钮、飞书式话题以及机器人互 @ 不在此阶段的支持范围。
- 可靠性仍遵循 [网关核心说明](dingtalk-core.md)：机器人 CALLBACK 为 fire-and-forget；未知投递不盲重发；隔离记录保留，不宣称端到端 exactly-once。
