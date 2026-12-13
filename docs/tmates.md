# 从飞书接入 TMates Managed Agent

一个 Botmux 话题对应一个 TMates run。Botmux 在本机启动内置的 Remote Runner，云端执行任务，最终正文由 Botmux 发回原话题。TMates 自带的消息通知保持关闭。无需另装本地 Agent CLI。

## 适用范围

需要一个可用的飞书或 Lark 应用、已有的 Managed Agent、能访问 TMates OpenAPI 的网络，以及已对目标空间完成 OAuth 授权的个人账号。请在有权使用该 Agent 的个人环境中配置。本机的工作目录和附件不会自动同步到云端。仓库、工具和权限由远端 Agent 决定。

每份配置只接受一个飞书应用下的一个真人 open ID。使用者应当就是个人凭据的持有人。应用与 open ID 的对应关系由部署者配置，网关负责验证个人凭据。只有绑定人直接发起的飞书消息可以启动任务。群里的其他成员、机器人、监听规则、定时任务和转交任务不能借用该身份。**群内回复对群成员可见**，请确认话题上下文和结果适合在对应范围内共享。

## 配置

1. 在 `botmux setup` 或 Dashboard 中为飞书机器人选择 **TMates Managed Agent**。菜单表示内置支持，启动会话时才校验私有配置。模型和推理强度留空时沿用 Agent 默认值。
2. 在运行 Botmux 的主机上创建私有 JSON 文件，放在工作区和代码仓库之外。使用绝对路径。在 POSIX 上文件须归运行用户所有，权限建议为 `0600`，父目录建议为 `0700`。Windows 上用文件 ACL 限制访问。不要把 JWT 写进 `bots.json`、会话环境变量、命令行或日志。
3. 在该机器人的环境变量中设置 `TMATES_BOT_PROFILE` 为这个文件的绝对路径。新开话题验证。请为不同身份分开部署，避免其他本机进程拥有同一文件的读取权限。

![飞书机器人创建页中的 TMates 选项](screenshots/tmates-setup.png)

私有文件示例，以下内容均为占位值。根据所在环境的 TMates OpenAPI 文档填入网关 HTTPS 源地址和路由头 `domain`，地址不带 API 路径。ID 使用字符串，可选的 `managedAgentVersionId` 可固定版本。

```json
{
  "baseUrl": "https://gateway.example.org",
  "domain": "example;v1",
  "managedAgentId": "42",
  "larkAppId": "cli_example",
  "userOpenId": "ou_example",
  "jwt": "<personal JWT>"
}
```

直接编辑既有飞书机器人的 `bots.json` 时，合并以下字段，保留原有应用、访问控制等配置。切换自其他 CLI 时清除旧的自定义启动器、路径和不适用的模型设置。内置提供方使用独立的握手能力，不继承自定义 Remote Runner 的委托斜杠命令。

```json
{
  "cliId": "remote-runner",
  "wrapperCli": "botmux tmates-runner",
  "env": {
    "TMATES_BOT_PROFILE": "/private/config/tmates.json"
  }
}
```

## 验证与恢复

- 用绑定的账号新建话题，让 Agent 记住一个数字并只回复该数字。续问它加一后的值，确认沿用同一个 run。可在执行中停止本轮，关闭话题时会等待远端停止并归档。
- 每次请求前重新读取私有文件。凭据到期时，用相同账号的新凭据原子替换文件并保持权限。更换网关、账号、应用或目标 Agent 后应新开话题。
- 遇到审批或表单，请到 TMates 人工处理。避免同时从其他入口向同一 run 输入内容。Botmux 不代答表单，也不代为授权。
- 对于单个 `AskUserQuestion` 表单，Botmux 需在表单打开时识别同一轮的工具调用，确认其已收到回答，再核对后续唯一正文和新的输入通道。权限审批、多个表单、表单关闭过快或记录不完整时，可能无法自动确认答复。
- 如果出现 `tmates_hil_unverified`，请按提示中的 run 编号到 TMates 核对操作结果和最终答复。不要重发原指令。核对后关闭该话题，如需继续请另开话题。重启或点击重试不会解除这项限制。
- 重启后，Botmux 会接续未完成的轮次。若最终答复尚未确认投递，会按原消息 ID 和正文摘要从 TMates 取回并核对。恢复只读历史，不会重新发送问题。请在确认投递前保留远端记录。
- 一次恢复最多携带 4 条未确认答复，序列化正文合计不超过 3 MiB。遇到超大回复、历史缺失或校验失败时，请直接在 TMates 查看原文。
- 若首次创建回执丢失，先在 TMates 核实并处理已有任务，再新开话题。续问回执丢失时会查询原 run 核对输入，未确认前不会重复发送。超时或关闭状态不确定时，请先确认远端任务状态，避免重复执行。
