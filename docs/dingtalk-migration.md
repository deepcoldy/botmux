# 钉钉通道迁移到官方插件

主仓已不再内置 DingTalk Stream transport、gateway、连接生命周期、fleet member 或专用 Dashboard 配置 API。通道由官方插件 [`@botmux-ai/plugin-dingtalk`](https://github.com/botmux-ai/botmux-plugin-dingtalk) 通过通用 Core IM 通道扩展点提供；飞书、企微和 native-gateway SDK 不依赖该插件。

## 安装与启用

可以在 Dashboard 的「插件 → 插件市场」安装，也可以在宿主终端运行：

```bash
botmux plugin install @botmux-ai/plugin-dingtalk
botmux plugin enable dingtalk
botmux plugin service start dingtalk
```

插件市场目录：<https://github.com/botmux-ai/plugin-market>。

安装后使用 `botmux dingtalk-plugin setup` 添加新连接，使用 `botmux dingtalk-plugin status --json` 核对已有连接。插件已启用时，`botmux dingtalk …` 也通过通用插件 CLI 分派执行；未安装或未启用时，该命令只显示迁移指引，不会启动旧 gateway。

## 旧配置原样保留

插件 v0.1.0 与旧内置实现使用相同的数据根和连接注册结构：

```text
~/.botmux/dingtalk/
└── connections/<clientId 的 SHA-256>/
    ├── config.json
    ├── secrets/
    ├── state.json
    └── core-data/
```

显式设置过 `BOTMUX_DINGTALK_ROOT` 时，安装和运行插件必须继续使用同一个值与同一个 `HOME`。旧 `config.json` 的 `version`、`clientId`、`corpId`、`robotCode`、`allowedUsers`、`admins`、`groupSessionMode`、`hideLocalAddresses`、`secretFile` / `secretEnv`、`displayName` 和 `managedCore` 字段保持兼容。secret 文件内容、路径引用、权限和期望运行状态不由迁移 shim 改写。插件额外分配的 Web proxy 端口范围是运行时派生状态，不要求用户手工编辑旧配置。

主仓的迁移探测只检查连接目录中是否存在 `config.json`，不打开配置正文或 secret。即使旧配置正文已经损坏，探测也不会删除、修复或覆盖它；supervisor 日志会给出插件安装提示。已安装官方插件时，日志改为提示插件 service 接管与状态核对方式。

如果连接注册目录本身的类型或权限异常，探测结果为“状态未知”而不是“从未配置”：主机仍按待恢复的配置处理，日志只提示检查 `BOTMUX_DINGTALK_ROOT` / `~/.botmux/dingtalk`，不会建议删除旧数据。插件注册表 `~/.botmux/plugins-registry.json` 使用严格读取；截断或损坏时同样只提示先备份、修复注册表，恢复前不会显示 `plugin install` 命令，避免把未知状态误当成空注册表覆盖。

## 平滑切换与双连防护

1. 在升级前停止旧版全部 DingTalk gateway；正常 `botmux restart` 会先停止旧 fleet，并保留旧 gateway 的优雅退出时间。若旧 supervisor 异常退出，新 supervisor 也会对持久化的旧 `dingtalk-*` 行做一次窄化回收：重新核验旧 argv 中的注册表配置路径、configId 与进程身份后才发送停止信号，不会启动新的内置 gateway。
2. 备份整个私有数据根，不要把 secret 备份到公开目录。
3. 安装、启用并启动官方插件 service，保持原 `HOME`、数据根和配置路径不变。
4. 先运行 `botmux dingtalk-plugin status --json`，确认连接清单和 Stream 状态，再发送测试消息。
5. 确认前不要同时运行旧、新两套 gateway。

插件复用每个连接原有的 `gateway.lock` 和运行状态证据；发现旧 gateway 仍存活时会等待，而不是再建立一条连接。旧配置已被移动或删除、导致新 supervisor 无法把命令行与成员名重新绑定时，回收会保持 fail closed 并留下警告，需要在宿主手工核对并停止旧进程。实例锁只保护同一数据根，不提供跨主机或跨 `HOME` 的单活保证。

保存过的旧 Dashboard 地址 `#/bot-defaults?provider=dingtalk…` 现在只显示迁移卡片，指向插件市场和安装命令。安装后的总览卡片、连接状态和详情页面全部使用通用 IM 通道插件 UI，不再请求旧的 `/api/dingtalk/*` 接口。

完整配置字段、安全边界、真实租户上线前检查和 CLI 说明以[官方插件文档](https://github.com/botmux-ai/botmux-plugin-dingtalk#readme)为准。
