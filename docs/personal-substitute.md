# 个人替身（以本人身份代答）

个人替身把「谁可以承接本人身份代答」提升为机器级配置：**一台机器最多选择一个目标 Bot**。功能默认关闭；未配置 `personalSubstitute` 时，现有 Bot 的触发、工具和回复身份均不改变。

## 快速配置

在 Dashboard「全局设置 → 个人替身」中选择目标 Bot，确认 `im-user-bridge` 的就绪、已认证且支持发送状态，再配置触发规则并保存。桥接状态在页面上明确显示；未就绪时可先保存关闭态配置。

也可编辑 `~/.botmux/config.json`：

```json
{
  "personalSubstitute": {
    "enabled": true,
    "targetBotAppId": "cli_target",
    "targets": [{ "openId": "ou_owner" }],
    "enableGroup": true,
    "enableDm": false,
    "requireMention": true,
    "triggerPrefixes": ["/ai", "!ai"],
    "groupRequirePrefix": true,
    "dmRequirePrefix": false,
    "ownerPresencePauseMinutes": 30,
    "readOnlyTools": true,
    "customPrompt": "回答简洁；不确定时明确说明，不替本人作承诺。"
  }
}
```

开启时必须显式选择 `targetBotAppId`。只有该 Bot 能以本人身份回复；其它 Bot 上遗留的 `substituteMode.replyAsOwner` 自动失效并记录日志，其「以 Bot 自身身份代答」仍可继续使用。已冻结但尚未投递的非目标 owner 回合会明确失败，不会换成 Bot 身份，也不会改投到新目标。

### 从旧配置迁移

如果某些 Bot 仍开启旧的 `replyAsOwner`，全局卡片与对应 Bot 页面会显示迁移提示。点击「一键迁移到全局个人替身」后：

1. 先写入全局唯一目标，立即建立跨 Bot 互斥；
2. 显式复制所选 Bot 的目标、会话名单、关键词、回复方式与签名等规则；
3. 再逐个清除旧 Bot 的 `replyAsOwner`，保留其它 per-bot 字段。

清理或在线重载失败会列出对应 Bot；可直接重试。即使发生部分失败，全局互斥仍然有效。已启用全局配置时，迁移入口不会静默切换到另一个目标。

## 场景与会话范围

- `enableGroup`：普通群与话题群，默认 `true`。
- `enableDm`：私聊/直连会话，默认 `false`。关闭时保持 Bot 原有私聊行为；开启后才可能把符合条件的私聊回合作为个人替身。
- `chatScope`：`all`（默认）、`allowlist` 或 `blocklist`。
- `chats`：`allowlist` 使用的会话 ID 列表。
- `excludedChats`：硬黑名单，**永远优先于白名单**，也不能被单群 `/substitute on`、自定义恢复口令或值守模式绕过。
- `topicGroups`：是否覆盖话题群，默认 `true`。
- `topicActiveSessionTrigger`：已有活跃话题会话时是否仍允许个人替身触发，默认 `true`。
- `replyMode`：`thread`（默认）或 `quote`。
- `disableControlCard`：是否关闭既有替身控制卡。

## 触发规则

群聊默认要求「明确 @本人 + 触发前缀」。例如：

```text
@本人 /ai 这个问题怎么回答？
```

交给模型的正文为 `这个问题怎么回答？`，不包含 `/ai`。前缀按完整首 token 匹配，`/ai` 不会匹配 `/aix` 或 `/ai-pause`。剥离只发生在模型输入车道；`/ai /stop` 不会变成管理命令。

- `requireMention`：群聊是否必须 @本人，默认 `true`。设为 `false` 后可由前缀单独触发。
- `triggerPrefixes`：默认 `['/ai', '!ai']`；Dashboard 支持逗号或空格分隔。不得与内置管理命令、`/substitute`、暂停/恢复口令冲突。**显式保存为空数组 `[]` 表示不要求触发前缀**：此时 `groupRequirePrefix` / `dmRequirePrefix` 暂不生效（偏好仍保留，重新填入前缀后自动恢复），群聊的 `requireMention`、白/黑名单、发送人过滤、关键词与在场暂停等门禁依旧生效；配置中完全省略该字段时沿用默认前缀。
- `groupRequirePrefix`：群聊是否必须有前缀，默认 `true`。
- `dmRequirePrefix`：私聊是否必须有前缀，默认 `true`。
- `keywords`：可选的大小写不敏感关键词子串过滤，语义与既有替身关键词一致。
- `ownerCommandChats` 默认空。仅限平台只读代答，配置单个本人目标及其应用内 open ID。列入的群内，本人可用 `!`、`！`、`!!` 或 `！！` 加任意指令（两个叹号可混用全半角，也可用空格隔开），无需 @自己，也不受本人活跃暂停限制。手动暂停和群范围仍有效。其他成员的触发条件保持不变。
- `trustedSenderOpenIds`：可信发送者可免前缀；若 `requireMention=true`，仍必须 @本人。它不绕过权限、只读、黑名单或外群边界。
- `ignoredSenderOpenIds`：始终忽略这些发送者。
- `ignoreMentionsBetweenTargets`：抑制配置对象之间的互触发。

## 值守、主人发言静默与手动暂停

```json
{
  "dutyMode": {
    "enabled": true,
    "until": 1780000000000,
    "allowMentionWithoutPrefix": true,
    "allowDmWithoutPrefix": false
  },
  "ownerPresencePauseMinutes": 30,
  "explicitPrefixBypassesPresencePause": true,
  "pauseCommand": "/ai-pause",
  "resumeCommand": "/ai-resume"
}
```

- 值守期间可分别允许「群里 @本人免前缀」与「私聊免前缀」。`until` 是 epoch 毫秒；到达该时刻后，下一条消息自动恢复常规门控，不需要重启。
- `ownerPresencePauseMinutes=0`（默认）关闭主人发言静默。大于 0 时，本人在某会话发言后，该会话静默指定分钟数。记录使用原事件时间，历史补扫不会制造新的静默窗口。
- `explicitPrefixBypassesPresencePause=true`（默认）允许他人在静默窗口内用明确触发（群聊为 @本人 + 前缀）唤起；它**不能**绕过手动暂停、黑名单、权限或外群规则。
- `pauseCommand` / `resumeCommand` 可选且需精确匹配。只有配置目标本人且具备既有操作权限时才生效；暂停按 Bot + 会话持久化，显式前缀也不能绕过。恢复只解除手动暂停，不清除主人发言时间或其它规则。

优先级可概括为：**黑名单/权限/安全边界 → 手动暂停 → 主人发言静默（显式触发可按配置绕过）→ 值守/可信发送者前缀放宽 → 常规 @、前缀与关键词规则**。

## 自定义提示词、签名与只读安全

- `customPrompt`：仅在个人替身触发回合注入，用于人设、语气、回答原则与拒答边界；最多 4000 字符。换行和 Tab 可用于排版，其它控制字符会被拒绝。Dashboard「自定义中心」的「个人替身触发回合」场景使用同一生产 prompt builder 预览已保存内容。
- `ownerSendSignature`：代答末尾签名；留空继承管家签名。签名走既有幂等追加层，并冻结到精确回合。带本人代答署名的桥接消息不会再次触发自替身，也不会被记作本人主动发言；成功投递的桥接消息 ID 还会作为有界持久证据记录，因此后续修改签名也不会让旧答案重新触发。若独立证据写入失败，当前进程会先保留内存围栏，恢复时还会只读复用 output-delivery-journal 中已投递回执，不重发消息。
- `readOnlyTools`：全局个人替身默认 `true`，复用既有硬只读约束、会话级冻结准入与 output-delivery-journal 幂等发送。只读能力支持范围见 [本人身份代答与只读工具](./substitute-owner-read-only.md)。普通历史会话不会被回溯降格为个人替身会话。

## 外部会话

- `allowExternal=false`（默认）：外部群、外部联系人或无法确认 `external === false` 的会话直接静默，不触发个人替身。
- `allowExternal=true`：显式允许外部会话，但外部/未知证据仍强制使用既有 fail-closed 只读降级，裁掉跨会话飞书私聊、内部文档、通讯录等读取工具。即使把内部只读档设为 `false`，外部会话也不会获得这些读取能力。

## 兼容与配置热生效

- 全局 `personalSubstitute.enabled !== true` 时，旧 per-bot `substituteMode.replyAsOwner` 保持原行为，便于尚未迁移的安装。
- 全局开启且目标有效时，目标 Bot 使用全局规则；其它 Bot 只失去本人身份投递能力，Bot 自身身份代答不受影响。
- 配置通过现有 global-config 快照与 BotRegistry 热重载生效。回合已经冻结的 owner 身份若不再满足全局目标，会 fail-closed，不会悄悄换身份。
