# 按会话切换 Codex 网关

同一个机器人可让普通群沿用原有模型，同时允许操作员在当前会话用 `/models` 选择一个备用模型。切换只影响当前话题或共享会话。请确认备用网关有权处理会话历史。

## 配置

在 `bots.json` 中为已有机器人添加或合并以下字段。保留原有身份、权限等配置，示例中的模型和端口需替换成已验证可用的值。

```json
{
  "cliId": "codex",
  "codexRpcInput": false,
  "replyCardActions": true,
  "customModelsOnly": true,
  "customModels": ["base/a", "base/b"],
  "modelDisplayNames": { "extra/model": "备用模型" },
  "codexModelRoute": {
    "model": "extra/model",
    "provider": "primary",
    "port": 9123,
    "defaultChats": [],
    "defaultTasks": [],
    "excludeChats": [],
    "excludeKeywords": ["oncall", "告警"]
  }
}
```

- 默认关闭。仅用于本机托管的原生 Codex 终端。不要与 wrapper、profile、共享服务、远程后端或 RPC 输入组合使用。
- `customModels` 列出主网关模型。备用模型须独立于该列表和机器人默认模型。模型列表由管理员维护，BotMux 不自动探活。
- 普通群无需加入 `defaultChats`。在已有会话发 `/models`，使用有操作权限且在解析后允许名单内的身份选择备用模型。私聊还要求会话创建者在名单中。休眠会话保存选择，恢复时生效。取消固定后，下次启动重新按默认规则解析。
- `defaultChats` 和 `defaultTasks` 分别按会话所在聊天 ID、定时任务 ID 显式启用默认路由。普通任务遇到已切换的群会话会独立开话题，避免复用其模型。依赖固定投递位置的任务请先验证。
- `excludeChats` 优先。关键词按大小写不敏感的子串匹配群名、标题、首次记录的群启动消息或定时任务名称与提示词。它不会持续检查对话的每一轮。必须排除的群请填写 ID。

## 本机准备

在运行 Codex 的用户环境中启动可信的回环网关，提供 `http://127.0.0.1:9123/v1` 下的 Responses API。请只用受控的本机端口，并限制凭据文件的读权限。

当前 Codex home 的 `config.toml` 中，`model_provider` 必须与配置的 `provider` 相同。该提供方仅支持 `name`、`base_url`、`wire_api = "responses"` 和 `auth`，其中 `auth` 使用 `command = "cat"` 与文件路径参数 `args`。额外的认证头等配置会阻止备用启动。

在同一个 Codex home 内准备 `botmux-route.key`（备用网关凭据）和 `botmux-route-models.json`（Codex 格式的备用模型目录）。BotMux 在启动时通过 CLI 参数覆盖地址、凭据文件路径和模型目录，保持原 provider ID 以便恢复同一线程。不会写入原配置或复制凭据。

修改或移除路由后，请重新加载机器人配置并重启对应会话。已经运行中的 CLI 不会自动切换。

## 验证示例

下图是合成会话通过命令处理器生成的卡片选项和启动解析结果。可对照检查普通群、排除群和默认启用的群。

![离线命令与卡片测试输出](assets/codex-manual-route.png)
